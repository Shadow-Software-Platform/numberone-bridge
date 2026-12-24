import fsp from 'node:fs/promises';
import http, { IncomingMessage, Server, ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import {
  DEFAULT_COMPRESSION_THRESHOLD_BYTES,
  DEFAULT_MAX_DECOMPRESSED_BODY_BYTES,
  DEFAULT_MAX_WIRE_BODY_BYTES,
  SUPPORTED_REQUEST_ENCODINGS,
  SUPPORTED_RESPONSE_ENCODINGS,
  SUPPORTED_SSE_ENCODINGS,
  compressPayload,
  negotiateEncoding,
  readAndDecompressRequestBody
} from '../core/compression.js';
import { verifyPassword } from '../core/password.js';
import {
  AggregationGroupBy,
  GroupRole,
  RepoRole,
  TenantRole
} from '../core/types.js';
import { BridgeError } from '../domain/commands.js';
import { canReadGroup, canReadTenant } from '../domain/rbac.js';
import { BridgeEngine } from '../engine/bridge-engine.js';
import {
  BridgeTlsConfig,
  DEFAULT_BRIDGE_PORT,
  DeploymentPlatform,
  VIEWER_PRODUCT_NAME,
  normalizeBasePath
} from '../runtime/config.js';
import { BridgeStreamSimulator } from '../simulator/stream-simulator.js';
import {
  AuthConfig,
  ResolvedAuthConfig,
  authenticateRequest,
  resolveAuthConfig,
  tryAuthenticateRequest
} from './auth.js';
import { CliAuthManager } from './cli-auth.js';
import type { VerifiedLocalIdentity } from './local-auth.js';
import { assertCookieCsrfSafe } from './google-oauth.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_DIR = path.resolve(MODULE_DIR, '../../ui');
const DEFAULT_UI_VENDOR_DIR = path.resolve(MODULE_DIR, '../../dist/ui-vendor');

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const COMPRESSIBLE_STATIC_EXTS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg']);
const activeRequestByRes = new WeakMap<ServerResponse, IncomingMessage>();
const pendingWriteByRes = new WeakMap<ServerResponse, Promise<void>>();

export interface BridgeHttpServerOptions {
  engine: BridgeEngine;
  host?: string;
  port?: number;
  auth?: AuthConfig;
  cliAuth?: CliAuthManager | { ttlSeconds?: number; pollIntervalMs?: number };
  serveUi?: boolean;
  uiDir?: string;
  corsOrigin?: string;
  basePath?: string;
  trustProxy?: boolean;
  tls?: BridgeTlsConfig;
  shutdownDrainMs?: number;
  metricsPublic?: boolean;
  platform?: DeploymentPlatform;
  version?: string;
  maxBodyBytes?: number;
  maxDecompressedBodyBytes?: number;
  simulator?: BridgeStreamSimulator;
}

function appendVaryAcceptEncoding(res: ServerResponse): void {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', 'Accept-Encoding');
    return;
  }
  const asStr = Array.isArray(existing) ? existing.join(', ') : String(existing);
  if (!asStr.toLowerCase().includes('accept-encoding')) {
    res.setHeader('Vary', `${asStr}, Accept-Encoding`);
  }
}

function writeCompressedBuffer(
  res: ServerResponse,
  statusCode: number,
  contentType: string,
  rawBuf: Buffer,
  options?: { headOnly?: boolean; cacheControl?: string; allowCompression?: boolean }
): void {
  if (res.writableEnded || res.destroyed) return;
  const headOnly = Boolean(options?.headOnly);
  const cacheControl = options?.cacheControl ?? 'no-store';
  const allowCompression = options?.allowCompression !== false;

  const req = activeRequestByRes.get(res);
  const encoding = allowCompression
    ? negotiateEncoding(req?.headers?.['accept-encoding'], SUPPORTED_RESPONSE_ENCODINGS)
    : 'identity';

  if (allowCompression) {
    appendVaryAcceptEncoding(res);
  }

  if (!allowCompression || encoding === 'identity' || rawBuf.length < DEFAULT_COMPRESSION_THRESHOLD_BYTES) {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('Content-Length', rawBuf.length);
    res.end(headOnly ? undefined : rawBuf);
    return;
  }

  const writePromise = compressPayload(rawBuf, encoding, DEFAULT_COMPRESSION_THRESHOLD_BYTES)
    .then((result) => {
      if (res.writableEnded || res.destroyed) return;
      res.statusCode = statusCode;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', cacheControl);
      if (result.encoding !== 'identity') {
        res.setHeader('Content-Encoding', result.encoding);
      }
      res.setHeader('Content-Length', result.body.length);
      res.end(headOnly ? undefined : result.body);
    })
    .catch(() => {
      if (res.writableEnded || res.destroyed) return;
      res.statusCode = statusCode;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', cacheControl);
      res.setHeader('Content-Length', rawBuf.length);
      res.end(headOnly ? undefined : rawBuf);
    });
  pendingWriteByRes.set(res, writePromise);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded) return;
  const serialized = JSON.stringify(body);
  writeCompressedBuffer(
    res,
    statusCode,
    'application/json; charset=utf-8',
    Buffer.from(serialized, 'utf8')
  );
}

function sendText(res: ServerResponse, statusCode: number, contentType: string, text: string): void {
  if (res.writableEnded) return;
  writeCompressedBuffer(res, statusCode, contentType, Buffer.from(text, 'utf8'));
}

function sendRedirect(res: ServerResponse, location: string, setCookies?: string[]): void {
  if (res.writableEnded) return;
  if (setCookies && setCookies.length > 0) {
    res.setHeader('Set-Cookie', setCookies);
  }
  res.statusCode = 302;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', location);
  res.end();
}

function parseGroupBy(raw: string | null): AggregationGroupBy {
  if (raw === 'group' || raw === 'owner' || raw === 'tenant') return raw;
  return 'tenant';
}

function parseOptionalInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) ? n : undefined;
}

function parseOptionalTimestampMs(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d{1,15}$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) && num >= 0 ? num : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

async function readJsonBody(
  req: IncomingMessage,
  maxWireBytes: number,
  maxDecompressedBytes = Math.max(maxWireBytes, DEFAULT_MAX_DECOMPRESSED_BODY_BYTES)
): Promise<unknown> {
  const buf = await readAndDecompressRequestBody(req, {
    maxWireBytes,
    maxDecompressedBytes
  });
  if (buf.length === 0) return {};
  const text = buf.toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new BridgeError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new BridgeError(400, 'INVALID_URI', 'Malformed URI component.');
  }
}

/**
 * Non-blocking HTTP/HTTPS & SSE server exposing the Number One Bridge REST API,
 * realtime SSE stream, operational health/metrics probes, and the default
 * `bridge-main-viewer` web UI on port 8080 (swappable via `--api-only` / `--viewer-dir`).
 */
export class BridgeHttpServer {
  public readonly engine: BridgeEngine;
  private readonly host: string;
  private readonly port: number;
  private readonly auth: ResolvedAuthConfig;
  private readonly cliAuth: CliAuthManager;
  private readonly serveUi: boolean;
  private readonly uiDir: string;
  private readonly corsOrigin?: string;
  private readonly basePath: string;
  private readonly trustProxy: boolean;
  private readonly tls?: BridgeTlsConfig;
  private readonly shutdownDrainMs: number;
  private readonly metricsPublic: boolean;
  private readonly platform: DeploymentPlatform;
  private readonly version: string;
  private readonly maxBodyBytes: number;
  private readonly maxDecompressedBodyBytes: number;
  private readonly simulator?: BridgeStreamSimulator;

  private server: Server | https.Server | null = null;
  private boundAddress: { host: string; port: number; url: string; protocol: 'http' | 'https' } | null = null;
  private startedAtMs = Date.now();
  private ready = false;
  private draining = false;

  constructor(options: BridgeHttpServerOptions) {
    this.engine = options.engine;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? DEFAULT_BRIDGE_PORT;
    this.auth = resolveAuthConfig(options.auth);
    this.cliAuth =
      options.cliAuth instanceof CliAuthManager
        ? options.cliAuth
        : new CliAuthManager(options.cliAuth);
    this.serveUi = options.serveUi ?? true;
    this.uiDir = path.resolve(options.uiDir ?? DEFAULT_UI_DIR);
    this.corsOrigin = options.corsOrigin;
    this.basePath = normalizeBasePath(options.basePath);
    this.trustProxy = options.trustProxy ?? false;
    this.tls = options.tls;
    this.shutdownDrainMs = Math.max(0, options.shutdownDrainMs ?? 0);
    this.metricsPublic = options.metricsPublic ?? false;
    this.platform = options.platform ?? 'standalone';
    this.version = options.version ?? '0.3.0';
    this.maxBodyBytes = Math.max(4096, options.maxBodyBytes ?? DEFAULT_MAX_WIRE_BODY_BYTES);
    this.maxDecompressedBodyBytes = Math.max(
      this.maxBodyBytes,
      options.maxDecompressedBodyBytes ??
        (options.maxBodyBytes !== undefined
          ? options.maxBodyBytes * 4
          : DEFAULT_MAX_DECOMPRESSED_BODY_BYTES)
    );
    this.simulator = options.simulator;

    this.engine.sseHub.setRuntimeMetaProvider(() => ({
      devHeaderAuth: Boolean(this.auth.allowDevHeaderAuth),
      localAuthEnabled: Boolean(this.auth.localAuth),
      localNeedsSetup: this.auth.localAuth
        ? this.auth.localAuth.needsInitialSetup(this.engine.projection)
        : false,
      localAdminEmail: this.auth.localAuth?.primaryAdminEmail ?? null,
      googleOAuthEnabled: Boolean(this.auth.googleOAuth),
      googleOAuthMode: this.auth.googleOAuth?.mode ?? null,
      googleClientId: this.auth.googleOAuth?.clientId ?? null,
      simulatorAvailable: Boolean(this.simulator),
      simulatorRunning: this.simulator?.isRunning() ?? false,
      viewerName: VIEWER_PRODUCT_NAME,
      platform: this.platform,
      version: this.version,
      listenPort: this.boundAddress?.port ?? this.port
    }));
  }

  public getAddress(): { host: string; port: number; url: string; protocol: 'http' | 'https' } | null {
    return this.boundAddress;
  }

  public isReady(): boolean {
    return this.ready && !this.draining;
  }

  public beginDrain(): void {
    this.draining = true;
  }

  public async listen(): Promise<{ host: string; port: number; url: string; protocol: 'http' | 'https' }> {
    this.draining = false;
    await this.engine.start();
    if (this.auth.localAuth) {
      await this.auth.localAuth.ensureSessionKey(this.engine.store.dataDir);
      if (this.auth.localAuth.bootstrapPassword || this.auth.localAuth.bootstrapPasswordHash) {
        await this.engine.bootstrapLocalAdmin({
          adminEmail: this.auth.localAuth.primaryAdminEmail,
          password: this.auth.localAuth.bootstrapPassword,
          passwordHash: this.auth.localAuth.bootstrapPasswordHash
        });
      }
    }
    if (this.auth.googleOAuth) {
      await this.auth.googleOAuth.ensureSessionKey(this.engine.store.dataDir);
    }

    if (this.tls) {
      const [cert, key, ca] = await Promise.all([
        fsp.readFile(path.resolve(this.tls.certPath)),
        fsp.readFile(path.resolve(this.tls.keyPath)),
        this.tls.caPath ? fsp.readFile(path.resolve(this.tls.caPath)) : Promise.resolve(undefined)
      ]);
      this.server = https.createServer(
        {
          cert,
          key,
          ca,
          requestCert: Boolean(this.tls.requestClientCert),
          rejectUnauthorized: Boolean(this.tls.requestClientCert)
        },
        (req, res) => {
          void this.handleRequest(req, res);
        }
      );
    } else {
      this.server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
    }

    // Keep-alive tuned for ALB / Cloud Foundry GoRouter / NGINX / IIS reverse proxies
    this.server.keepAliveTimeout = 65_000;
    this.server.headersTimeout = 66_000;

    await new Promise<void>((resolve, reject) => {
      const srv = this.server!;
      srv.once('error', reject);
      srv.listen(this.port, this.host, () => {
        srv.off('error', reject);
        resolve();
      });
    });

    const addr = this.server.address() as AddressInfo;
    const displayHost = addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address;
    const protocol: 'http' | 'https' = this.tls ? 'https' : 'http';
    this.startedAtMs = Date.now();
    this.ready = true;
    this.boundAddress = {
      host: addr.address,
      port: addr.port,
      protocol,
      url: `${protocol}://${displayHost}:${addr.port}${this.basePath}`
    };
    return this.boundAddress;
  }

  public async close(): Promise<void> {
    this.draining = true;
    this.ready = false;

    if (this.shutdownDrainMs > 0 && this.server) {
      await new Promise((resolve) => setTimeout(resolve, this.shutdownDrainMs));
    }

    this.simulator?.stop();
    this.engine.sseHub.stop();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    await this.engine.stop();
    this.boundAddress = null;
  }

  private applyCommonHeaders(res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (this.auth.googleOAuth?.mode === 'gis') {
      // Required by Google Identity Services (GIS) so Authorized JavaScript Origins work on localhost & HTTPS
      res.setHeader('Referrer-Policy', 'no-referrer-when-downgrade');
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    } else {
      res.setHeader('Referrer-Policy', 'no-referrer');
    }
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Bridge-Viewer', VIEWER_PRODUCT_NAME);

    if (this.corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', this.corsOrigin);
      if (this.corsOrigin !== '*') {
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, Content-Encoding, X-Bridge-Principal, X-Requested-With, Last-Event-ID'
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'X-Bridge-Seq, X-Bridge-Viewer, Content-Encoding'
      );
    }
  }

  private stripBasePath(pathname: string): string | null {
    if (!this.basePath) return pathname;
    if (pathname === this.basePath) return '/';
    if (pathname.startsWith(`${this.basePath}/`)) {
      return pathname.slice(this.basePath.length) || '/';
    }
    // Always allow direct root health probes (ECS / K8s / CF / LB) even when basePath is set
    if (pathname === '/api/v1/health' || pathname.startsWith('/api/v1/health/')) {
      return pathname;
    }
    return null;
  }

  private formatPrometheusMetrics(): string {
    const head = this.engine.store.getHead();
    const sse = this.engine.sseHub.getStats();
    const uptimeSeconds = Math.max(0, Math.round((Date.now() - this.startedAtMs) / 100) / 10);
    const tenantCount = Object.keys(this.engine.projection.tenants).length;
    const groupCount = Object.keys(this.engine.projection.groups).length;
    const repoCount = Object.keys(this.engine.projection.repos).length;

    return [
      '# HELP numberone_bridge_ready Whether the Bridge service is ready to accept traffic (1=ready, 0=draining).',
      '# TYPE numberone_bridge_ready gauge',
      `numberone_bridge_ready ${this.isReady() ? 1 : 0}`,
      '# HELP numberone_bridge_uptime_seconds Service uptime in seconds.',
      '# TYPE numberone_bridge_uptime_seconds gauge',
      `numberone_bridge_uptime_seconds ${uptimeSeconds}`,
      '# HELP numberone_bridge_journal_last_seq Latest committed sequence number in the SHA-256 event journal.',
      '# TYPE numberone_bridge_journal_last_seq counter',
      `numberone_bridge_journal_last_seq ${head.lastSeq}`,
      '# HELP numberone_bridge_write_queue_depth Current pending writes in AsyncWriteQueue.',
      '# TYPE numberone_bridge_write_queue_depth gauge',
      `numberone_bridge_write_queue_depth ${this.engine.store.getWriteQueueDepth()}`,
      '# HELP numberone_bridge_sse_active_clients Currently connected SSE subscriber clients.',
      '# TYPE numberone_bridge_sse_active_clients gauge',
      `numberone_bridge_sse_active_clients ${sse.activeClients}`,
      '# HELP numberone_bridge_sse_frames_total Total SSE frames pushed to subscribers.',
      '# TYPE numberone_bridge_sse_frames_total counter',
      `numberone_bridge_sse_frames_total ${sse.totalFramesSent}`,
      '# HELP numberone_bridge_sse_dropped_frames_total Total SSE frames coalesced/dropped under slow-client backpressure.',
      '# TYPE numberone_bridge_sse_dropped_frames_total counter',
      `numberone_bridge_sse_dropped_frames_total ${sse.totalDroppedFrames}`,
      '# HELP numberone_bridge_event_loop_lag_ms Measured Node.js event loop lag in milliseconds.',
      '# TYPE numberone_bridge_event_loop_lag_ms gauge',
      `numberone_bridge_event_loop_lag_ms ${sse.eventLoopLagMs}`,
      '# HELP numberone_bridge_tenants_total Registered tenants in the CQRS projection.',
      '# TYPE numberone_bridge_tenants_total gauge',
      `numberone_bridge_tenants_total ${tenantCount}`,
      '# HELP numberone_bridge_groups_total Registered groups in the CQRS projection.',
      '# TYPE numberone_bridge_groups_total gauge',
      `numberone_bridge_groups_total ${groupCount}`,
      '# HELP numberone_bridge_streams_total Registered Number One repository streams.',
      '# TYPE numberone_bridge_streams_total gauge',
      `numberone_bridge_streams_total ${repoCount}`,
      ''
    ].join('\n');
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    activeRequestByRes.set(res, req);
    try {
      await this.handleRequestInner(req, res);
    } finally {
      const pending = pendingWriteByRes.get(res);
      if (pending) {
        await pending;
      }
    }
  }

  private async handleRequestInner(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.applyCommonHeaders(res);

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const forwardedHost = this.trustProxy ? req.headers['x-forwarded-host'] : undefined;
    const forwardedProto = this.trustProxy ? req.headers['x-forwarded-proto'] : undefined;
    const hostHeader =
      (typeof forwardedHost === 'string' ? forwardedHost.split(',')[0]?.trim() : undefined) ??
      req.headers.host ??
      `${this.host}:${this.port}`;
    const rawProto =
      (typeof forwardedProto === 'string' ? forwardedProto.split(',')[0]?.trim().toLowerCase() : undefined) ??
      (this.tls ? 'https' : 'http');
    const protoHeader = rawProto === 'https' ? 'https' : 'http';

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `${protoHeader}://${hostHeader}`);
    } catch {
      sendJson(res, 400, { error: { code: 'INVALID_URL', message: 'Malformed request URL.' } });
      return;
    }

    const routedPathname = this.stripBasePath(url.pathname);
    if (routedPathname === null) {
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } });
      return;
    }

    // Mutate a scoped URL copy whose pathname is relative to basePath
    const scopedUrl = new URL(url.toString());
    scopedUrl.pathname = routedPathname;

    try {
      if (routedPathname.startsWith('/api/v1')) {
        await this.routeApi(method, scopedUrl, req, res);
        return;
      }

      if (this.serveUi && (method === 'GET' || method === 'HEAD')) {
        if (routedPathname === '/viewer-config.js') {
          const oauth = this.auth.googleOAuth;
          const local = this.auth.localAuth;
          const payload = JSON.stringify({
            viewerName: VIEWER_PRODUCT_NAME,
            version: this.version,
            basePath: this.basePath,
            platform: this.platform,
            defaultPort: DEFAULT_BRIDGE_PORT,
            listenPort: this.boundAddress?.port ?? this.port,
            localAuthEnabled: Boolean(local),
            localNeedsSetup: local ? local.needsInitialSetup(this.engine.projection) : false,
            localAdminEmail:
              local && local.needsInitialSetup(this.engine.projection)
                ? local.primaryAdminEmail
                : null,
            googleOAuthEnabled: Boolean(oauth),
            googleOAuthMode: oauth?.mode ?? null,
            googleClientId: oauth?.clientId ?? null,
            authLoginUrl: oauth?.hasRedirectFlow() ? `${this.basePath}/api/v1/auth/google/login` : null,
            authNonceUrl: oauth ? `${this.basePath}/api/v1/auth/google/nonce` : null,
            authIdTokenUrl: oauth ? `${this.basePath}/api/v1/auth/google/id-token` : null,
            authLogoutUrl: `${this.basePath}/api/v1/auth/logout`
          });
          sendText(
            res,
            200,
            'application/javascript; charset=utf-8',
            `window.__BRIDGE_MAIN_VIEWER_CONFIG__ = Object.freeze(${payload});\n`
          );
          return;
        }
        const normalizedStatic =
          routedPathname === '/bridge-main-viewer' || routedPathname === '/bridge-main-viewer/'
            ? '/'
            : routedPathname.startsWith('/bridge-main-viewer/')
              ? routedPathname.slice('/bridge-main-viewer'.length)
              : routedPathname;
        await this.serveStaticAsset(normalizedStatic, method === 'HEAD', res);
        return;
      }

      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } });
    } catch (err) {
      if (err instanceof BridgeError) {
        sendJson(res, err.statusCode, { error: { code: err.code, message: err.message } });
        return;
      }
      if (err instanceof ZodError) {
        sendJson(res, 400, {
          error: {
            code: 'VALIDATION_ERROR',
            message: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
            issues: err.issues
          }
        });
        return;
      }
      sendJson(res, 500, {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected internal error occurred.'
        }
      });
    }
  }

  private async routeApi(
    method: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    let rawPath = url.pathname;
    while (rawPath.length > 1 && rawPath.endsWith('/')) {
      rawPath = rawPath.slice(0, -1);
    }
    const pathname = rawPath || '/';
    const segments = pathname.split('/').filter(Boolean); // ['api', 'v1', ...]

    // Public liveness / readiness / startup health probes
    if (method === 'GET' && pathname === '/api/v1/health/live') {
      const code = this.draining ? 503 : 200;
      sendJson(res, code, {
        status: this.draining ? 'draining' : 'alive',
        service: 'numberone-bridge',
        viewer: VIEWER_PRODUCT_NAME,
        now: new Date().toISOString()
      });
      return;
    }

    if (method === 'GET' && (pathname === '/api/v1/health/ready' || pathname === '/api/v1/health/startup')) {
      const ok = this.isReady();
      sendJson(res, ok ? 200 : 503, {
        status: ok ? 'ready' : this.draining ? 'draining' : 'starting',
        service: 'numberone-bridge',
        viewer: VIEWER_PRODUCT_NAME,
        version: this.version,
        pid: process.pid,
        startedAt: new Date(this.startedAtMs).toISOString(),
        capabilities: {
          repoMove: true,
          repoMerge: true,
          repoDelete: true,
          categoryManagement: true,
          sseHistoryWindow: true,
          subtasks: true,
          compression: true,
          compactViews: true,
          v12EventTypes: true,
          chainGapHealing: true,
          highResTelemetry: true,
          threeDVisualization: true
        },
        compression: {
          requestEncodings: SUPPORTED_REQUEST_ENCODINGS,
          responseEncodings: SUPPORTED_RESPONSE_ENCODINGS,
          sseEncodings: SUPPORTED_SSE_ENCODINGS,
          maxWireBodyBytes: this.maxBodyBytes,
          maxDecompressedBodyBytes: this.maxDecompressedBodyBytes
        },
        journalLastSeq: this.engine.store.getHead().lastSeq,
        now: new Date().toISOString()
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/health') {
      const head = this.engine.store.getHead();
      sendJson(res, this.draining ? 503 : 200, {
        status: this.draining ? 'draining' : 'ok',
        service: 'numberone-bridge',
        viewer: VIEWER_PRODUCT_NAME,
        version: this.version,
        pid: process.pid,
        startedAt: new Date(this.startedAtMs).toISOString(),
        platform: this.platform,
        defaultPort: DEFAULT_BRIDGE_PORT,
        listenPort: this.boundAddress?.port ?? this.port,
        basePath: this.basePath || '/',
        uptimeSeconds: Math.max(0, Math.round((Date.now() - this.startedAtMs) / 100) / 10),
        architecture: 'event-sourced-non-blocking',
        capabilities: {
          repoMove: true,
          repoMerge: true,
          repoDelete: true,
          categoryManagement: true,
          sseHistoryWindow: true,
          subtasks: true,
          compression: true,
          compactViews: true,
          v12EventTypes: true,
          chainGapHealing: true,
          highResTelemetry: true,
          threeDVisualization: true
        },
        compression: {
          requestEncodings: SUPPORTED_REQUEST_ENCODINGS,
          responseEncodings: SUPPORTED_RESPONSE_ENCODINGS,
          sseEncodings: SUPPORTED_SSE_ENCODINGS,
          maxWireBodyBytes: this.maxBodyBytes,
          maxDecompressedBodyBytes: this.maxDecompressedBodyBytes
        },
        journal: {
          lastSeq: head.lastSeq,
          lastHash: head.lastHash,
          activeSegment: head.activeSegment,
          writeQueueDepth: this.engine.store.getWriteQueueDepth()
        },
        sse: this.engine.sseHub.getStats(),
        features: {
          devHeaderAuth: Boolean(this.auth.allowDevHeaderAuth),
          localAuthEnabled: Boolean(this.auth.localAuth),
          localNeedsSetup: this.auth.localAuth
            ? this.auth.localAuth.needsInitialSetup(this.engine.projection)
            : false,
          localAdminEmail:
            this.auth.localAuth && this.auth.localAuth.needsInitialSetup(this.engine.projection)
              ? this.auth.localAuth.primaryAdminEmail
              : null,
          googleOAuthEnabled: Boolean(this.auth.googleOAuth),
          googleOAuthMode: this.auth.googleOAuth?.mode ?? null,
          googleClientId: this.auth.googleOAuth?.clientId ?? null,
          simulatorAvailable: Boolean(this.simulator),
          simulatorRunning: this.simulator?.isRunning() ?? false,
          serveUi: this.serveUi,
          tlsEnabled: Boolean(this.tls)
        },
        now: new Date().toISOString()
      });
      return;
    }

    const requestOrigin = `${url.protocol}//${url.host}`;
    const isHttps = url.protocol === 'https:';

    // ---- Authentication Status, Local Auth, Device Keys & Google OAuth ----
    if (method === 'GET' && pathname === '/api/v1/auth/status') {
      const currentActor = tryAuthenticateRequest(req, url, this.engine.projection, this.auth);
      const oauth = this.auth.googleOAuth;
      const oauthEnabled = Boolean(oauth);
      const local = this.auth.localAuth;
      sendJson(res, 200, {
        authenticated: Boolean(currentActor),
        actor: currentActor,
        methods: {
          localAuth: {
            enabled: Boolean(local),
            needsSetup: local ? local.needsInitialSetup(this.engine.projection) : false,
            adminEmail: local?.primaryAdminEmail ?? null,
            deviceKeysEnabled: Boolean(local)
          },
          googleOAuth: {
            enabled: oauthEnabled,
            mode: oauth?.mode ?? null,
            clientId: oauth?.clientId ?? null,
            loginUrl: oauth?.hasRedirectFlow() ? `${this.basePath}/api/v1/auth/google/login` : null,
            nonceUrl: oauthEnabled ? `${this.basePath}/api/v1/auth/google/nonce` : null,
            idTokenUrl: oauthEnabled ? `${this.basePath}/api/v1/auth/google/id-token` : null,
            logoutUrl: `${this.basePath}/api/v1/auth/logout`
          },
          cliAuth: {
            enabled: true,
            startUrl: `${this.basePath}/api/v1/auth/cli/start`,
            pollUrl: `${this.basePath}/api/v1/auth/cli/poll`,
            exchangeUrl: `${this.basePath}/api/v1/auth/cli/exchange`
          },
          bearerToken: true,
          devHeaderAuth: Boolean(this.auth.allowDevHeaderAuth)
        }
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/auth/google/nonce') {
      const google = this.auth.googleProvider;
      if (!google) {
        throw new BridgeError(
          404,
          'OAUTH_NOT_CONFIGURED',
          'Google OAuth is not configured on this Bridge instance.'
        );
      }
      const { nonce, setCookieHeader } = google.createNonceCookie({
        basePath: this.basePath,
        isHttps
      });
      res.setHeader('Set-Cookie', setCookieHeader);
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, { nonce, clientId: google.clientId });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/google/id-token') {
      const google = this.auth.googleProvider;
      if (!google) {
        throw new BridgeError(
          404,
          'OAUTH_NOT_CONFIGURED',
          'Google OAuth is not configured on this Bridge instance.'
        );
      }
      assertCookieCsrfSafe(req, requestOrigin, this.corsOrigin);
      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as {
        credential?: unknown;
        idToken?: unknown;
      };
      const rawCredential =
        typeof body.credential === 'string'
          ? body.credential.trim()
          : typeof body.idToken === 'string'
            ? body.idToken.trim()
            : '';
      if (!rawCredential) {
        throw new BridgeError(400, 'MISSING_CREDENTIAL', 'Missing Google ID token credential.');
      }

      const clearTxCookie = google.clearTxCookieHeader(this.basePath, isHttps);
      const tx = google.readTxCookie(req);
      const expectedNonce = tx && tx.state === 'gis' ? tx.nonce : undefined;

      let identity;
      try {
        identity = await google.verifyIdToken(rawCredential, expectedNonce);
      } catch (err) {
        res.setHeader('Set-Cookie', clearTxCookie);
        throw err;
      }

      if (!google.isEmailAuthorized(identity.email, identity.hostedDomain, this.engine.projection)) {
        const clearSessionCookie = google.clearSessionCookieHeader(this.basePath, isHttps);
        res.setHeader('Set-Cookie', [clearTxCookie, clearSessionCookie]);
        throw new BridgeError(
          403,
          'EMAIL_NOT_ALLOWED',
          'Your Google account email is not authorized for this Bridge instance. Ask an admin to add your user in Settings → Maintenance.'
        );
      }

      const { actor: googleActor, setCookieHeader } = google.createSessionCookie(identity, {
        basePath: this.basePath,
        isHttps,
        projection: this.engine.projection
      });

      const existingByEmail = googleActor.email
        ? this.engine.projection.findActivePrincipalByEmail(googleActor.email)
        : undefined;
      const existingPrincipal =
        existingByEmail ?? this.engine.projection.principals[googleActor.principalId];
      const targetPrincipalId =
        existingByEmail?.principalId ?? googleActor.principalId;
      if (
        !existingPrincipal ||
        existingPrincipal.status === 'deleted' ||
        existingPrincipal.displayName !== googleActor.displayName ||
        existingPrincipal.email !== googleActor.email ||
        (googleActor.isSystemAdmin && existingPrincipal.isAdmin !== true)
      ) {
        const registerActor =
          targetPrincipalId === googleActor.principalId
            ? googleActor
            : { ...googleActor, principalId: targetPrincipalId };
        await this.engine.registerPrincipal(registerActor, {
          principalId: targetPrincipalId,
          displayName: googleActor.displayName,
          kind: 'human',
          email: googleActor.email,
          ...(googleActor.isSystemAdmin ? { isAdmin: true } : {})
        });
      }

      res.setHeader('Set-Cookie', [clearTxCookie, setCookieHeader]);
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, {
        authenticated: true,
        actor: googleActor
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/auth/google/login') {
      const google = this.auth.googleProvider;
      if (!google) {
        throw new BridgeError(
          404,
          'OAUTH_NOT_CONFIGURED',
          'Google OAuth is not configured on this Bridge instance.'
        );
      }
      const { authorizationUrl, setCookieHeader } = google.createLoginTransaction({
        requestOrigin,
        basePath: this.basePath,
        returnTo: url.searchParams.get('returnTo'),
        isHttps
      });
      sendRedirect(res, authorizationUrl, [setCookieHeader]);
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/auth/google/callback') {
      const google = this.auth.googleProvider;
      if (!google) {
        throw new BridgeError(
          404,
          'OAUTH_NOT_CONFIGURED',
          'Google OAuth is not configured on this Bridge instance.'
        );
      }
      const clearTxCookie = google.clearTxCookieHeader(this.basePath, isHttps);
      const homeBase = this.basePath ? `${this.basePath}/` : '/';

      const oauthError = url.searchParams.get('error');
      if (oauthError) {
        sendRedirect(res, `${homeBase}?authError=oauth_cancelled`, [clearTxCookie]);
        return;
      }

      const code = url.searchParams.get('code')?.trim() ?? '';
      const state = url.searchParams.get('state')?.trim() ?? '';
      const tx = google.readTxCookie(req);

      if (!code || !state || !tx || !google.validateCallbackState(tx, state)) {
        res.setHeader('Set-Cookie', clearTxCookie);
        throw new BridgeError(
          400,
          'INVALID_OAUTH_STATE',
          'Invalid or expired Google OAuth transaction state. Please start sign-in again.'
        );
      }

      let identity;
      try {
        identity = await google.exchangeCodeAndVerifyIdentity(code, tx);
      } catch (err) {
        res.setHeader('Set-Cookie', clearTxCookie);
        throw err;
      }

      if (!google.isEmailAuthorized(identity.email, identity.hostedDomain, this.engine.projection)) {
        const clearSessionCookie = google.clearSessionCookieHeader(this.basePath, isHttps);
        sendRedirect(res, `${homeBase}?authError=email_not_allowed`, [
          clearTxCookie,
          clearSessionCookie
        ]);
        return;
      }

      const { actor: googleActor, setCookieHeader } = google.createSessionCookie(identity, {
        basePath: this.basePath,
        isHttps,
        projection: this.engine.projection
      });

      const existingByEmail = googleActor.email
        ? this.engine.projection.findActivePrincipalByEmail(googleActor.email)
        : undefined;
      const existingPrincipal =
        existingByEmail ?? this.engine.projection.principals[googleActor.principalId];
      const targetPrincipalId =
        existingByEmail?.principalId ?? googleActor.principalId;
      if (
        !existingPrincipal ||
        existingPrincipal.status === 'deleted' ||
        existingPrincipal.displayName !== googleActor.displayName ||
        existingPrincipal.email !== googleActor.email ||
        (googleActor.isSystemAdmin && existingPrincipal.isAdmin !== true)
      ) {
        const registerActor =
          targetPrincipalId === googleActor.principalId
            ? googleActor
            : { ...googleActor, principalId: targetPrincipalId };
        await this.engine.registerPrincipal(registerActor, {
          principalId: targetPrincipalId,
          displayName: googleActor.displayName,
          kind: 'human',
          email: googleActor.email,
          ...(googleActor.isSystemAdmin ? { isAdmin: true } : {})
        });
      }

      sendRedirect(res, tx.returnTo, [clearTxCookie, setCookieHeader]);
      return;
    }

    // ---- Local Email+Password & Device Security Key Auth (Zero Cloud Required) ----
    if (method === 'POST' && pathname === '/api/v1/auth/local/setup') {
      const local = this.auth.localProvider;
      if (!local) {
        throw new BridgeError(
          404,
          'LOCAL_AUTH_DISABLED',
          'Local authentication is disabled on this Bridge instance.'
        );
      }
      assertCookieCsrfSafe(req, requestOrigin, this.corsOrigin);
      if (!local.needsInitialSetup(this.engine.projection)) {
        throw new BridgeError(
          409,
          'ALREADY_INITIALIZED',
          'Local admin password is already configured. Please sign in instead.'
        );
      }
      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as {
        email?: unknown;
        displayName?: unknown;
        password?: unknown;
      };
      const rawEmail =
        typeof body.email === 'string' && body.email.trim().length > 0
          ? body.email.trim().toLowerCase()
          : local.primaryAdminEmail;
      if (!local.isAdminEmail(rawEmail)) {
        throw new BridgeError(
          403,
          'EMAIL_NOT_ADMIN',
          `First-time setup is restricted to the configured admin email (${local.primaryAdminEmail}).`
        );
      }
      const rawPassword = typeof body.password === 'string' ? body.password : '';
      await this.engine.bootstrapLocalAdmin({
        adminEmail: rawEmail,
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        password: rawPassword
      });
      const created = this.engine.projection.findActivePrincipalByEmail(rawEmail)!;
      const sanitizedIdentity: VerifiedLocalIdentity = {
        principalId: created.principalId,
        displayName: created.displayName || created.principalId,
        ...(created.email ? { email: created.email } : {}),
        isAdmin: created.isAdmin === true
      };
      const { actor: localActor, setCookieHeader } = local.createSessionCookie({
        principal: sanitizedIdentity,
        authMethod: 'local_password',
        basePath: this.basePath,
        isHttps
      });
      res.setHeader('Set-Cookie', setCookieHeader);
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 201, {
        authenticated: true,
        actor: localActor
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/local/login') {
      const local = this.auth.localProvider;
      if (!local) {
        throw new BridgeError(
          404,
          'LOCAL_AUTH_DISABLED',
          'Local authentication is disabled on this Bridge instance.'
        );
      }
      assertCookieCsrfSafe(req, requestOrigin, this.corsOrigin);
      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as {
        email?: unknown;
        password?: unknown;
      };
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const remoteIp = req.socket.remoteAddress ?? 'unknown';
      const ipRateKey = `login:ip:${remoteIp}`;
      const emailRateKey = email ? `login:email:${email}` : '';
      local.checkRateLimit(ipRateKey);
      if (emailRateKey) local.checkRateLimit(emailRateKey);

      const verifiedUser = await local.lookupVerifiedEmailAccount(
        email,
        password,
        this.engine.projection
      );
      if (!verifiedUser) {
        local.recordFailure(ipRateKey);
        if (emailRateKey) local.recordFailure(emailRateKey);
        throw new BridgeError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
      }
      local.clearFailures(ipRateKey);
      if (emailRateKey) local.clearFailures(emailRateKey);

      const { actor: localActor, setCookieHeader } = local.createSessionCookie({
        principal: verifiedUser,
        authMethod: 'local_password',
        basePath: this.basePath,
        isHttps
      });
      res.setHeader('Set-Cookie', setCookieHeader);
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, {
        authenticated: true,
        actor: localActor
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/device-key/challenge') {
      const local = this.auth.localProvider;
      if (!local) {
        throw new BridgeError(
          404,
          'LOCAL_AUTH_DISABLED',
          'Device security key login is disabled on this Bridge instance.'
        );
      }
      assertCookieCsrfSafe(req, requestOrigin, this.corsOrigin);
      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as { keyId?: unknown };
      const keyId = typeof body.keyId === 'string' ? body.keyId.trim() : '';
      const deviceKey = keyId ? this.engine.projection.deviceKeys[keyId] : undefined;
      const owner = deviceKey ? this.engine.projection.principals[deviceKey.principalId] : undefined;
      if (
        !deviceKey ||
        !deviceKey.active ||
        deviceKey.keyType !== 'ecdsa_p256' ||
        !owner ||
        owner.status === 'deleted'
      ) {
        throw new BridgeError(
          404,
          'DEVICE_KEY_NOT_FOUND',
          'Device security key is unknown or has been revoked.'
        );
      }
      const { challenge, setCookieHeader } = local.createDeviceChallenge({
        keyId,
        basePath: this.basePath,
        isHttps
      });
      res.setHeader('Set-Cookie', setCookieHeader);
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, { keyId, challenge });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/device-key/verify') {
      const local = this.auth.localProvider;
      if (!local) {
        throw new BridgeError(
          404,
          'LOCAL_AUTH_DISABLED',
          'Device security key login is disabled on this Bridge instance.'
        );
      }
      assertCookieCsrfSafe(req, requestOrigin, this.corsOrigin);
      const remoteIp = req.socket.remoteAddress ?? 'unknown';
      const rateKey = `dkey:ip:${remoteIp}`;
      local.checkRateLimit(rateKey);

      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as {
        keyId?: unknown;
        challenge?: unknown;
        signature?: unknown;
        deviceKey?: unknown;
      };
      const clearChallengeCookie = local.clearChallengeCookieHeader(this.basePath, isHttps);

      let matched: {
        identity: VerifiedLocalIdentity;
        keyId: string;
        deviceName: string;
      };

      if (typeof body.deviceKey === 'string' && body.deviceKey.trim().length > 0) {
        const hit = local.lookupVerifiedDeviceRecord(body.deviceKey, this.engine.projection);
        if (!hit) {
          local.recordFailure(rateKey);
          res.setHeader('Set-Cookie', clearChallengeCookie);
          throw new BridgeError(
            401,
            'DEVICE_KEY_INVALID',
            'Device security key is invalid or has been revoked.'
          );
        }
        matched = hit;
      } else {
        const keyId = typeof body.keyId === 'string' ? body.keyId.trim() : '';
        const challenge = typeof body.challenge === 'string' ? body.challenge.trim() : '';
        const signature = typeof body.signature === 'string' ? body.signature.trim() : '';
        if (!keyId || !challenge || !signature) {
          local.recordFailure(rateKey);
          res.setHeader('Set-Cookie', clearChallengeCookie);
          throw new BridgeError(
            400,
            'INVALID_DEVICE_PROOF',
            'Provide either { keyId, challenge, signature } or { deviceKey }.'
          );
        }
        try {
          const verified = local.verifyDeviceChallengeSignature({
            req,
            keyId,
            challenge,
            signature,
            projection: this.engine.projection
          });
          matched = {
            identity: verified.identity,
            keyId: verified.keyId,
            deviceName: verified.deviceName
          };
        } catch (err) {
          local.recordFailure(rateKey);
          res.setHeader('Set-Cookie', clearChallengeCookie);
          throw err;
        }
      }

      local.clearFailures(rateKey);
      const { actor: localActor, setCookieHeader } = local.createSessionCookie({
        principal: matched.identity,
        authMethod: 'device_key',
        deviceKeyId: matched.keyId,
        basePath: this.basePath,
        isHttps
      });
      res.setHeader('Set-Cookie', [clearChallengeCookie, setCookieHeader]);
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, {
        authenticated: true,
        actor: localActor,
        keyId: matched.keyId,
        deviceName: matched.deviceName
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/logout') {
      const google = this.auth.googleProvider;
      const local = this.auth.localProvider;
      const hasAnyCookie = Boolean(
        (google && google.hasSessionCookie(req)) || (local && local.hasSessionCookie(req))
      );
      if (hasAnyCookie) {
        assertCookieCsrfSafe(req, requestOrigin, this.corsOrigin);
      }
      const clearCookies: string[] = [];
      if (google) {
        google.revokeSessionFromRequest(req);
        clearCookies.push(google.clearSessionCookieHeader(this.basePath, isHttps));
      }
      if (local) {
        local.revokeSessionFromRequest(req);
        clearCookies.push(local.clearSessionCookieHeader(this.basePath, isHttps));
        clearCookies.push(local.clearChallengeCookieHeader(this.basePath, isHttps));
      }
      if (clearCookies.length > 0) {
        res.setHeader('Set-Cookie', clearCookies);
      }
      sendJson(res, 200, { ok: true, signedOut: true });
      return;
    }

    // ---- CLI Device-Code Login & Headless Credential Exchange (No Static Tokens Required) ----
    if (method === 'POST' && pathname === '/api/v1/auth/cli/start') {
      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as {
        client?: unknown;
        deviceName?: unknown;
        hostname?: unknown;
        label?: unknown;
      };
      const remoteIp = req.socket.remoteAddress ?? 'unknown';
      const started = this.cliAuth.startRequest({
        client: typeof body.client === 'string' ? body.client : undefined,
        deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
        hostname: typeof body.hostname === 'string' ? body.hostname : undefined,
        label: typeof body.label === 'string' ? body.label : undefined,
        origin: requestOrigin,
        basePath: this.basePath,
        rateKey: remoteIp
      });
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 201, started);
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/cli/poll') {
      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as {
        requestId?: unknown;
        pollSecret?: unknown;
      };
      const remoteIp = req.socket.remoteAddress ?? 'unknown';
      const polled = this.cliAuth.pollRequest({
        requestId: typeof body.requestId === 'string' ? body.requestId : '',
        pollSecret: typeof body.pollSecret === 'string' ? body.pollSecret : '',
        rateKey: remoteIp
      });
      res.setHeader('Cache-Control', 'no-store');
      if (polled.status === 'pending') {
        sendJson(res, 202, polled);
        return;
      }
      if (polled.status === 'approved') {
        sendJson(res, 200, polled);
        return;
      }
      if (polled.status === 'denied') {
        sendJson(res, 403, {
          status: 'denied',
          userCode: polled.userCode,
          error: { code: 'CLI_AUTH_DENIED', message: 'CLI login request was denied by the user.' }
        });
        return;
      }
      sendJson(res, 410, {
        status: polled.status,
        userCode: polled.userCode,
        error: {
          code: polled.status === 'consumed' ? 'CLI_AUTH_CONSUMED' : 'CLI_AUTH_EXPIRED',
          message:
            polled.status === 'consumed'
              ? 'CLI login credential has already been delivered.'
              : 'CLI login request expired. Start login again.'
        }
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/cli/exchange') {
      const local = this.auth.localProvider;
      if (!local) {
        throw new BridgeError(
          404,
          'LOCAL_AUTH_DISABLED',
          'Local / Device Key CLI exchange is disabled on this Bridge instance.'
        );
      }
      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as {
        deviceKey?: unknown;
        email?: unknown;
        password?: unknown;
        label?: unknown;
      };
      const remoteIp = req.socket.remoteAddress ?? 'unknown';
      const ipRateKey = `cli-exchange:ip:${remoteIp}`;
      local.checkRateLimit(ipRateKey);

      const requestedLabel =
        typeof body.label === 'string' && body.label.trim().length > 0
          ? body.label.trim().slice(0, 80)
          : 'n1-cli';

      let verifiedIdentity: VerifiedLocalIdentity | null = null;
      let exchangeAuthMethod: 'device_key' | 'local_password';

      if (typeof body.deviceKey === 'string' && body.deviceKey.trim().length > 0) {
        const hit = local.lookupVerifiedDeviceRecord(body.deviceKey, this.engine.projection);
        if (!hit) {
          local.recordFailure(ipRateKey);
          throw new BridgeError(
            401,
            'DEVICE_KEY_INVALID',
            'Device security key is invalid or has been revoked.'
          );
        }
        verifiedIdentity = hit.identity;
        exchangeAuthMethod = 'device_key';
      } else {
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const emailRateKey = email ? `cli-exchange:email:${email}` : '';
        if (emailRateKey) local.checkRateLimit(emailRateKey);
        const user = await local.lookupVerifiedEmailAccount(email, password, this.engine.projection);
        if (!user) {
          local.recordFailure(ipRateKey);
          if (emailRateKey) local.recordFailure(emailRateKey);
          throw new BridgeError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
        }
        if (emailRateKey) local.clearFailures(emailRateKey);
        verifiedIdentity = user;
        exchangeAuthMethod = 'local_password';
      }

      local.clearFailures(ipRateKey);
      const exchangeActor = {
        principalId: verifiedIdentity.principalId,
        displayName: verifiedIdentity.displayName,
        ...(verifiedIdentity.email ? { email: verifiedIdentity.email } : {}),
        isSystemAdmin: local.isAdminPrincipal(verifiedIdentity),
        authMethod: exchangeAuthMethod
      };
      const issued = await this.engine.issueApiToken(exchangeActor, {
        principalId: exchangeActor.principalId,
        label: requestedLabel
      });
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 201, {
        token: issued.rawToken,
        tokenId: issued.tokenId,
        prefix: issued.prefix,
        label: requestedLabel,
        actor: exchangeActor
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/metrics') {
      if (!this.metricsPublic) {
        authenticateRequest(req, url, this.engine.projection, this.auth);
      }
      sendText(res, 200, 'text/plain; version=0.0.4; charset=utf-8', this.formatPrometheusMetrics());
      return;
    }

    // All remaining endpoints require authentication
    const actor = authenticateRequest(req, url, this.engine.projection, this.auth);

    // Enforce CSRF verification on all cookie-authenticated state-changing requests
    if (
      actor.authMethod === 'google_oauth' ||
      actor.authMethod === 'local_password' ||
      actor.authMethod === 'device_key'
    ) {
      assertCookieCsrfSafe(req, requestOrigin, this.corsOrigin);
    }

    // ---- Real-Time Server-Sent Events (SSE) ----
    if (method === 'GET' && pathname === '/api/v1/sse') {
      const lastEventIdHeader = req.headers['last-event-id'];
      const lastEventId =
        (typeof lastEventIdHeader === 'string' ? lastEventIdHeader : undefined) ??
        url.searchParams.get('lastEventId') ??
        undefined;

      const historyModeRaw = url.searchParams.get('historyMode');
      const historyMode = historyModeRaw === 'window' ? 'window' : undefined;
      const sinceMs = parseOptionalTimestampMs(url.searchParams.get('since'));
      const untilMs = parseOptionalTimestampMs(url.searchParams.get('until'));
      const maxHistoryEvents = parseOptionalInt(url.searchParams.get('maxHistoryEvents'));
      const compact = url.searchParams.get('compact') === 'true';

      await this.engine.sseHub.handleConnection(
        req,
        res,
        actor,
        {
          groupBy: parseGroupBy(url.searchParams.get('groupBy')),
          tenantId: url.searchParams.get('tenantId') ?? undefined,
          groupId: url.searchParams.get('groupId') ?? undefined,
          ownerId: url.searchParams.get('ownerId') ?? undefined,
          repoId: url.searchParams.get('repoId') ?? undefined,
          ...(historyMode ? { historyMode } : {}),
          ...(sinceMs !== undefined ? { sinceMs } : {}),
          ...(untilMs !== undefined ? { untilMs } : {}),
          ...(maxHistoryEvents !== undefined ? { maxHistoryEvents } : {}),
          ...(compact ? { compact: true } : {})
        },
        lastEventId
      );
      return;
    }

    // ---- Identity, Principals, Local Passwords & Device Security Keys ----
    if (method === 'GET' && pathname === '/api/v1/me') {
      sendJson(res, 200, {
        actor,
        visibleTenantCount: this.engine.projection.listVisibleTenants(actor).length,
        visibleGroupCount: this.engine.projection.listVisibleGroups(actor).length,
        visibleRepoCount: this.engine.projection.listVisibleRepos(actor).length
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/local/password') {
      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as {
        principalId?: unknown;
        currentPassword?: unknown;
        newPassword?: unknown;
      };
      const requestedPrincipalId =
        typeof body.principalId === 'string' && body.principalId.trim().length > 0
          ? body.principalId.trim()
          : '';
      const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

      if (actor.isSystemAdmin) {
        const targetPrincipalId = requestedPrincipalId || actor.principalId;
        const targetRecord = this.engine.projection.principals[targetPrincipalId];
        if (!targetRecord || targetRecord.status === 'deleted') {
          throw new BridgeError(404, 'PRINCIPAL_NOT_FOUND', `User "${targetPrincipalId}" not found.`);
        }
        const result = await this.engine.setPrincipalPassword(actor, targetPrincipalId, newPassword);
        sendJson(res, 200, { ok: true, principal: result.principal });
        return;
      }

      if (requestedPrincipalId && requestedPrincipalId !== actor.principalId) {
        throw new BridgeError(403, 'FORBIDDEN', 'Only a System Admin may change another user password.');
      }
      const selfRecord = this.engine.projection.principals[actor.principalId];
      if (!selfRecord || selfRecord.status === 'deleted') {
        throw new BridgeError(404, 'PRINCIPAL_NOT_FOUND', `User "${actor.principalId}" not found.`);
      }
      if (selfRecord.passwordHash && actor.authMethod === 'local_password') {
        const currentPassword =
          typeof body.currentPassword === 'string' ? body.currentPassword : '';
        const ok = await verifyPassword(currentPassword, selfRecord.passwordHash);
        if (!ok) {
          throw new BridgeError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect.');
        }
      }
      const result = await this.engine.setPrincipalPassword(actor, actor.principalId, newPassword);
      sendJson(res, 200, { ok: true, principal: result.principal });
      return;
    }

    if (pathname === '/api/v1/auth/device-keys') {
      if (method === 'GET') {
        sendJson(res, 200, {
          deviceKeys: this.engine.projection.listVisibleDeviceKeys(actor)
        });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
        const result = await this.engine.registerDeviceKey(actor, body);
        sendJson(res, 201, result);
        return;
      }
    }

    if (
      segments[2] === 'auth' &&
      segments[3] === 'device-keys' &&
      segments.length === 5 &&
      method === 'DELETE'
    ) {
      const keyId = decodeSegment(segments[4]!);
      const result = await this.engine.revokeDeviceKey(actor, keyId);
      sendJson(res, 200, result);
      return;
    }

    // ---- Authenticated CLI Login Approval & Denial ----
    if (
      segments[2] === 'auth' &&
      segments[3] === 'cli' &&
      segments[4] === 'pending' &&
      segments.length === 6 &&
      method === 'GET'
    ) {
      const userCode = decodeSegment(segments[5]!);
      const pending = this.cliAuth.getPendingSummary(userCode);
      sendJson(res, 200, { pending, actor });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/cli/approve') {
      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as {
        userCode?: unknown;
        label?: unknown;
      };
      const rawCode = typeof body.userCode === 'string' ? body.userCode : '';
      const pending = this.cliAuth.requirePendingForDecision(rawCode);
      const effectiveLabel =
        typeof body.label === 'string' && body.label.trim().length > 0
          ? body.label.trim().slice(0, 80)
          : pending.label;

      if (
        actor.isSystemAdmin &&
        actor.principalId !== 'system:admin' &&
        this.engine.projection.principals[actor.principalId]?.isAdmin !== true
      ) {
        await this.engine.registerPrincipal(actor, {
          principalId: actor.principalId,
          displayName: actor.displayName,
          kind: 'human',
          ...(actor.email ? { email: actor.email } : {}),
          isAdmin: true
        });
      }

      const issued = await this.engine.issueApiToken(actor, {
        principalId: actor.principalId,
        label: effectiveLabel
      });
      const updated = this.cliAuth.approveRequest(pending.userCode, {
        rawToken: issued.rawToken,
        tokenId: issued.tokenId,
        prefix: issued.prefix,
        label: effectiveLabel,
        actor: {
          principalId: actor.principalId,
          displayName: actor.displayName,
          ...(actor.email ? { email: actor.email } : {}),
          isSystemAdmin: actor.isSystemAdmin,
          authMethod: actor.authMethod
        }
      });
      sendJson(res, 200, {
        ok: true,
        status: updated.status,
        userCode: updated.userCode,
        tokenId: issued.tokenId,
        prefix: issued.prefix,
        label: effectiveLabel,
        actor
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/cli/deny') {
      const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as { userCode?: unknown };
      const rawCode = typeof body.userCode === 'string' ? body.userCode : '';
      const denied = this.cliAuth.denyRequest(rawCode);
      sendJson(res, 200, {
        ok: true,
        status: denied.status,
        userCode: denied.userCode
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/principals') {
      const all = this.engine.projection.listActiveSanitizedPrincipals();
      const visible =
        actor.isSystemAdmin || this.auth.allowDevHeaderAuth
          ? all
          : all.filter((p) => p.principalId === actor.principalId);
      sendJson(res, 200, { principals: visible.sort((a, b) => a.principalId.localeCompare(b.principalId)) });
      return;
    }

    if (method === 'POST' && (pathname === '/api/v1/principals' || pathname === '/api/v1/users')) {
      const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
      const result = await this.engine.registerPrincipal(actor, body);
      sendJson(res, 201, result);
      return;
    }

    if ((segments[2] === 'principals' || segments[2] === 'users') && segments.length === 4) {
      const principalId = decodeSegment(segments[3]!);
      if (method === 'PATCH') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
        const result = await this.engine.updatePrincipal(actor, principalId, body);
        sendJson(res, 200, result);
        return;
      }
      if (method === 'DELETE') {
        const result = await this.engine.deletePrincipal(actor, principalId);
        sendJson(res, 200, result);
        return;
      }
    }

    if (pathname === '/api/v1/tokens') {
      if (method === 'GET') {
        sendJson(res, 200, {
          tokens: this.engine.projection.listVisibleTokens(actor)
        });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
        const result = await this.engine.issueApiToken(actor, body);
        sendJson(res, 201, result);
        return;
      }
    }

    if (segments[2] === 'tokens' && segments.length === 4 && method === 'DELETE') {
      const tokenId = decodeSegment(segments[3]!);
      const result = await this.engine.revokeApiToken(actor, tokenId);
      sendJson(res, 200, result);
      return;
    }

    // ---- Aggregations (Grouped by Tenant, Group, or Owner) ----
    if (method === 'GET' && pathname === '/api/v1/aggregations') {
      const view = this.engine.getAggregatedView(actor, {
        groupBy: parseGroupBy(url.searchParams.get('groupBy')),
        tenantId: url.searchParams.get('tenantId') ?? undefined,
        groupId: url.searchParams.get('groupId') ?? undefined,
        ownerId: url.searchParams.get('ownerId') ?? undefined,
        repoId: url.searchParams.get('repoId') ?? undefined,
        search: url.searchParams.get('search') ?? undefined,
        includeArchived: url.searchParams.get('includeArchived') === 'true',
        compact: url.searchParams.get('compact') === 'true'
      });
      res.setHeader('X-Bridge-Seq', String(view.bridgeSeq));
      sendJson(res, 200, view);
      return;
    }

    // ---- Event Journal Audit & Integrity ----
    if (method === 'GET' && pathname === '/api/v1/events') {
      const events = await this.engine.queryAuditEvents(actor, {
        sinceSeq: parseOptionalInt(url.searchParams.get('sinceSeq')),
        tenantId: url.searchParams.get('tenantId') ?? undefined,
        groupId: url.searchParams.get('groupId') ?? undefined,
        repoId: url.searchParams.get('repoId') ?? undefined,
        type: url.searchParams.get('type') ?? undefined,
        limit: parseOptionalInt(url.searchParams.get('limit'))
      });
      sendJson(res, 200, {
        bridgeSeq: this.engine.projection.lastSeq,
        bridgeHash: this.engine.projection.lastHash,
        events
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/integrity/verify') {
      const report = await this.engine.verifyIntegrity();
      this.engine.sseHub.broadcastIntegrityReport(actor, report);
      sendJson(res, report.valid ? 200 : 409, report);
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/projections/rebuild') {
      if (!actor.isSystemAdmin) {
        throw new BridgeError(403, 'FORBIDDEN', 'Requires System Admin authority to trigger full projection replay.');
      }
      const resRebuild = await this.engine.hydrateProjection(true);
      sendJson(res, 200, {
        replayedEvents: resRebuild.replayedEvents,
        bridgeSeq: this.engine.projection.lastSeq,
        bridgeHash: this.engine.projection.lastHash
      });
      return;
    }

    // ---- Optional Simulator Controls (Demo Mode Only) ----
    if (pathname.startsWith('/api/v1/simulator/')) {
      if (!this.simulator) {
        throw new BridgeError(404, 'SIMULATOR_DISABLED', 'Simulator is disabled on this Bridge instance.');
      }
      if (method === 'POST' && pathname === '/api/v1/simulator/start') {
        const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as { intervalMs?: number };
        this.simulator.start(typeof body.intervalMs === 'number' ? body.intervalMs : 2200);
        this.engine.sseHub.broadcastRuntimeStatus();
        sendJson(res, 200, { running: true });
        return;
      }
      if (method === 'POST' && pathname === '/api/v1/simulator/stop') {
        this.simulator.stop();
        this.engine.sseHub.broadcastRuntimeStatus();
        sendJson(res, 200, { running: false });
        return;
      }
      if (method === 'POST' && pathname === '/api/v1/simulator/burst') {
        const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as { count?: number };
        const emitted = await this.simulator.emitBurst(typeof body.count === 'number' ? body.count : 6);
        sendJson(res, 200, { emitted });
        return;
      }
    }

    // ---- Tenants ----
    if (pathname === '/api/v1/tenants') {
      if (method === 'GET') {
        const includeArchived = url.searchParams.get('includeArchived') === 'true';
        sendJson(res, 200, { tenants: this.engine.projection.listVisibleTenants(actor, includeArchived) });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
        const result = await this.engine.createTenant(actor, body);
        sendJson(res, 201, result);
        return;
      }
    }

    if (segments[2] === 'tenants' && segments.length >= 4) {
      const tenantId = decodeSegment(segments[3]!);

      if (segments.length === 4) {
        if (method === 'GET') {
          const tenant = this.engine.projection.tenants[tenantId];
          if (!tenant) throw new BridgeError(404, 'TENANT_NOT_FOUND', `Tenant "${tenantId}" not found.`);
          if (!canReadTenant(this.engine.projection, actor, tenantId)) {
            throw new BridgeError(403, 'FORBIDDEN', 'You do not have read access to this tenant.');
          }
          const includeArchived = url.searchParams.get('includeArchived') === 'true';
          sendJson(res, 200, {
            tenant,
            groups: this.engine.projection.listVisibleGroups(actor, tenantId, includeArchived)
          });
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
          const result = await this.engine.updateTenant(actor, tenantId, body);
          sendJson(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await this.engine.archiveTenant(actor, tenantId);
          sendJson(res, 200, result);
          return;
        }
      }

      if (segments[4] === 'merge' && segments.length === 5 && method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
        const result = await this.engine.mergeTenant(actor, tenantId, body);
        sendJson(res, 200, result);
        return;
      }

      // /api/v1/tenants/:tenantId/members/:principalId
      if (segments[4] === 'members' && segments.length === 6) {
        const principalId = decodeSegment(segments[5]!);
        if (method === 'PUT') {
          const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as { role?: TenantRole };
          const result = await this.engine.grantTenantRole(
            actor,
            tenantId,
            principalId,
            body.role as TenantRole
          );
          sendJson(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await this.engine.revokeTenantRole(actor, tenantId, principalId);
          sendJson(res, 200, result);
          return;
        }
      }

      // /api/v1/tenants/:tenantId/groups
      if (segments[4] === 'groups' && segments.length === 5) {
        if (method === 'GET') {
          if (!this.engine.projection.tenants[tenantId]) {
            throw new BridgeError(404, 'TENANT_NOT_FOUND', `Tenant "${tenantId}" not found.`);
          }
          if (!canReadTenant(this.engine.projection, actor, tenantId)) {
            throw new BridgeError(403, 'FORBIDDEN', 'You do not have read access to this tenant.');
          }
          const includeArchived = url.searchParams.get('includeArchived') === 'true';
          sendJson(res, 200, {
            groups: this.engine.projection.listVisibleGroups(actor, tenantId, includeArchived)
          });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
          const result = await this.engine.createGroup(actor, tenantId, body);
          sendJson(res, 201, result);
          return;
        }
      }
    }

    // ---- Groups ----
    if (pathname === '/api/v1/groups' && method === 'GET') {
      const tenantId = url.searchParams.get('tenantId') ?? undefined;
      const includeArchived = url.searchParams.get('includeArchived') === 'true';
      sendJson(res, 200, { groups: this.engine.projection.listVisibleGroups(actor, tenantId, includeArchived) });
      return;
    }

    if (segments[2] === 'groups' && segments.length >= 4) {
      const groupId = decodeSegment(segments[3]!);

      if (segments.length === 4) {
        if (method === 'GET') {
          const group = this.engine.projection.groups[groupId];
          if (!group) throw new BridgeError(404, 'GROUP_NOT_FOUND', `Group "${groupId}" not found.`);
          if (!canReadGroup(this.engine.projection, actor, groupId)) {
            throw new BridgeError(403, 'FORBIDDEN', 'You do not have read access to this group.');
          }
          sendJson(res, 200, {
            group,
            repos: this.engine.projection.listVisibleRepos(actor, { groupId })
          });
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
          const result = await this.engine.updateGroup(actor, groupId, body);
          sendJson(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await this.engine.archiveGroup(actor, groupId);
          sendJson(res, 200, result);
          return;
        }
      }

      // /api/v1/groups/:groupId/members/:principalId
      if (segments[4] === 'members' && segments.length === 6) {
        const principalId = decodeSegment(segments[5]!);
        if (method === 'PUT') {
          const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as { role?: GroupRole };
          const result = await this.engine.grantGroupRole(
            actor,
            groupId,
            principalId,
            body.role as GroupRole
          );
          sendJson(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await this.engine.revokeGroupRole(actor, groupId, principalId);
          sendJson(res, 200, result);
          return;
        }
      }

      // /api/v1/groups/:groupId/repos
      if (segments[4] === 'repos' && segments.length === 5) {
        if (method === 'GET') {
          if (!this.engine.projection.groups[groupId]) {
            throw new BridgeError(404, 'GROUP_NOT_FOUND', `Group "${groupId}" not found.`);
          }
          if (!canReadGroup(this.engine.projection, actor, groupId)) {
            throw new BridgeError(403, 'FORBIDDEN', 'You do not have read access to this group.');
          }
          sendJson(res, 200, {
            repos: this.engine.projection.listVisibleRepos(actor, {
              groupId,
              compact: url.searchParams.get('compact') === 'true'
            })
          });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
          const result = await this.engine.registerRepo(actor, groupId, body);
          sendJson(res, 201, result);
          return;
        }
      }
    }

    // ---- Repos & Number One Streams ----
    if (pathname === '/api/v1/repos' && method === 'GET') {
      const repos = this.engine.projection.listVisibleRepos(actor, {
        tenantId: url.searchParams.get('tenantId') ?? undefined,
        groupId: url.searchParams.get('groupId') ?? undefined,
        ownerId: url.searchParams.get('ownerId') ?? undefined,
        includeArchived: url.searchParams.get('includeArchived') === 'true',
        compact: url.searchParams.get('compact') === 'true'
      });
      sendJson(res, 200, { repos });
      return;
    }

    if (segments[2] === 'repos' && segments.length >= 4) {
      const repoId = decodeSegment(segments[3]!);

      if (segments.length === 4) {
        if (method === 'GET') {
          const repo = this.engine.getRepoView(actor, repoId);
          sendJson(res, 200, { repo });
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
          const result = await this.engine.updateRepo(actor, repoId, body);
          sendJson(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await this.engine.archiveRepo(actor, repoId);
          sendJson(res, 200, result);
          return;
        }
      }

      if (segments[4] === 'move' && segments.length === 5 && method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
        const result = await this.engine.moveRepo(actor, repoId, body);
        sendJson(res, 200, result);
        return;
      }

      if (segments[4] === 'merge' && segments.length === 5 && method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
        const result = await this.engine.mergeRepo(actor, repoId, body);
        sendJson(res, 200, result);
        return;
      }

      if (segments[4] === 'transfer-ownership' && segments.length === 5 && method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
        const result = await this.engine.transferRepoOwnership(actor, repoId, body);
        sendJson(res, 200, result);
        return;
      }

      if (segments[4] === 'members' && segments.length === 6) {
        const principalId = decodeSegment(segments[5]!);
        if (method === 'PUT') {
          const body = (await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes)) as { role?: RepoRole };
          const result = await this.engine.grantRepoRole(
            actor,
            repoId,
            principalId,
            body.role as RepoRole
          );
          sendJson(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = await this.engine.revokeRepoRole(actor, repoId, principalId);
          sendJson(res, 200, result);
          return;
        }
      }

      if (segments[4] === 'streams' && segments[5] === 'events' && segments.length === 6) {
        if (method === 'POST') {
          const body = await readJsonBody(req, this.maxBodyBytes, this.maxDecompressedBodyBytes);
          const result = await this.engine.ingestStreamEvents(actor, repoId, body);
          sendJson(res, 202, result);
          return;
        }
        if (method === 'GET') {
          const events = await this.engine.queryRepoStreamEvents(actor, repoId, {
            sinceSeq: parseOptionalInt(url.searchParams.get('sinceSeq')),
            type: url.searchParams.get('type') ?? undefined,
            harness: url.searchParams.get('harness') ?? undefined,
            limit: parseOptionalInt(url.searchParams.get('limit'))
          });
          sendJson(res, 200, { repoId, events });
          return;
        }
      }
    }

    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `Route not found: ${method} ${pathname}` } });
  }

  private async serveStaticAsset(
    requestPath: string,
    headOnly: boolean,
    res: ServerResponse
  ): Promise<void> {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(requestPath);
    } catch {
      sendJson(res, 400, { error: { code: 'INVALID_URI', message: 'Malformed URI.' } });
      return;
    }

    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Path traversal denied.' } });
      return;
    }

    const segments = decodedPath.split('/');
    if (segments.some((s) => s === '..')) {
      sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Path traversal denied.' } });
      return;
    }

    const cleanRel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    let baseDir = this.uiDir;
    let relUnderBase = cleanRel;
    if (cleanRel.startsWith('vendor/')) {
      baseDir = DEFAULT_UI_VENDOR_DIR;
      relUnderBase = cleanRel.slice('vendor/'.length);
    }
    const resolved = path.resolve(baseDir, relUnderBase);
    const baseDirWithSep = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;

    if (resolved !== baseDir && !resolved.startsWith(baseDirWithSep)) {
      sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Path traversal denied.' } });
      return;
    }

    let filePath = resolved;
    try {
      const stat = await fsp.stat(filePath);
      if (stat.isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
    } catch {
      // Only SPA-fallback clean extension-less routes; missing files return 404
      if (path.extname(relUnderBase) || baseDir !== this.uiDir) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Static asset not found.' } });
        return;
      }
      filePath = path.join(this.uiDir, 'index.html');
    }

    try {
      const data = await fsp.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const cacheControl =
        ext === '.html' || ext === '.js' || ext === '.mjs' || ext === '.css'
          ? 'no-cache'
          : 'public, max-age=60';
      writeCompressedBuffer(
        res,
        200,
        STATIC_MIME_TYPES[ext] ?? 'application/octet-stream',
        data,
        {
          headOnly,
          cacheControl,
          allowCompression: COMPRESSIBLE_STATIC_EXTS.has(ext)
        }
      );
    } catch {
      sendJson(res, 404, { error: { code: 'UI_NOT_FOUND', message: 'Static UI asset not found.' } });
    }
  }
}
