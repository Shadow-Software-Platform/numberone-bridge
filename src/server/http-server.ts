import fsp from 'node:fs/promises';
import http, { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import {
  AggregationGroupBy,
  GroupRole,
  RepoRole,
  TenantRole
} from '../core/types.js';
import { BridgeError } from '../domain/commands.js';
import { canReadGroup, canReadTenant } from '../domain/rbac.js';
import { BridgeEngine } from '../engine/bridge-engine.js';
import { BridgeStreamSimulator } from '../simulator/stream-simulator.js';
import { AuthConfig, authenticateRequest } from './auth.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_DIR = path.resolve(MODULE_DIR, '../../ui');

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

export interface BridgeHttpServerOptions {
  engine: BridgeEngine;
  host?: string;
  port?: number;
  auth?: AuthConfig;
  serveUi?: boolean;
  uiDir?: string;
  corsOrigin?: string;
  maxBodyBytes?: number;
  simulator?: BridgeStreamSimulator;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded) return;
  const serialized = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(serialized, 'utf8'));
  res.end(serialized);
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

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new BridgeError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(buf);
  }

  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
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
 * Non-blocking HTTP & SSE server exposing the Number One Bridge REST API,
 * realtime SSE stream, and swappable static UI shell (ready for VectorUX).
 */
export class BridgeHttpServer {
  public readonly engine: BridgeEngine;
  private readonly host: string;
  private readonly port: number;
  private readonly auth: AuthConfig;
  private readonly serveUi: boolean;
  private readonly uiDir: string;
  private readonly corsOrigin?: string;
  private readonly maxBodyBytes: number;
  private readonly simulator?: BridgeStreamSimulator;

  private server: Server | null = null;
  private boundAddress: { host: string; port: number; url: string } | null = null;

  constructor(options: BridgeHttpServerOptions) {
    this.engine = options.engine;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 4100;
    this.auth = options.auth ?? { allowDevHeaderAuth: false };
    this.serveUi = options.serveUi ?? true;
    this.uiDir = path.resolve(options.uiDir ?? DEFAULT_UI_DIR);
    this.corsOrigin = options.corsOrigin;
    this.maxBodyBytes = Math.max(4096, options.maxBodyBytes ?? 2 * 1024 * 1024);
    this.simulator = options.simulator;

    this.engine.sseHub.setRuntimeMetaProvider(() => ({
      devHeaderAuth: Boolean(this.auth.allowDevHeaderAuth),
      simulatorAvailable: Boolean(this.simulator),
      simulatorRunning: this.simulator?.isRunning() ?? false
    }));
  }

  public getAddress(): { host: string; port: number; url: string } | null {
    return this.boundAddress;
  }

  public async listen(): Promise<{ host: string; port: number; url: string }> {
    await this.engine.start();

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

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
    this.boundAddress = {
      host: addr.address,
      port: addr.port,
      url: `http://${displayHost}:${addr.port}`
    };
    return this.boundAddress;
  }

  public async close(): Promise<void> {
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
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');

    if (this.corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', this.corsOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, X-Bridge-Principal, Last-Event-ID'
      );
      res.setHeader('Access-Control-Expose-Headers', 'X-Bridge-Seq');
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.applyCommonHeaders(res);

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const hostHeader = req.headers.host ?? `${this.host}:${this.port}`;
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${hostHeader}`);
    } catch {
      sendJson(res, 400, { error: { code: 'INVALID_URL', message: 'Malformed request URL.' } });
      return;
    }

    try {
      if (url.pathname.startsWith('/api/v1')) {
        await this.routeApi(method, url, req, res);
        return;
      }

      if (this.serveUi && (method === 'GET' || method === 'HEAD')) {
        await this.serveStaticAsset(url.pathname, method === 'HEAD', res);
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
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const segments = pathname.split('/').filter(Boolean); // ['api', 'v1', ...]

    // Public liveness / readiness health endpoint
    if (method === 'GET' && pathname === '/api/v1/health') {
      const head = this.engine.store.getHead();
      sendJson(res, 200, {
        status: 'ok',
        service: 'numberone-bridge',
        architecture: 'event-sourced-non-blocking',
        journal: {
          lastSeq: head.lastSeq,
          lastHash: head.lastHash,
          activeSegment: head.activeSegment,
          writeQueueDepth: this.engine.store.getWriteQueueDepth()
        },
        sse: this.engine.sseHub.getStats(),
        features: {
          devHeaderAuth: Boolean(this.auth.allowDevHeaderAuth),
          simulatorAvailable: Boolean(this.simulator),
          simulatorRunning: this.simulator?.isRunning() ?? false,
          serveUi: this.serveUi
        },
        now: new Date().toISOString()
      });
      return;
    }

    // All remaining endpoints require authentication
    const actor = authenticateRequest(req, url, this.engine.projection, this.auth);

    // ---- Real-Time Server-Sent Events (SSE) ----
    if (method === 'GET' && pathname === '/api/v1/sse') {
      const lastEventIdHeader = req.headers['last-event-id'];
      const lastEventId =
        (typeof lastEventIdHeader === 'string' ? lastEventIdHeader : undefined) ??
        url.searchParams.get('lastEventId') ??
        undefined;

      await this.engine.sseHub.handleConnection(
        req,
        res,
        actor,
        {
          groupBy: parseGroupBy(url.searchParams.get('groupBy')),
          tenantId: url.searchParams.get('tenantId') ?? undefined,
          groupId: url.searchParams.get('groupId') ?? undefined,
          ownerId: url.searchParams.get('ownerId') ?? undefined,
          repoId: url.searchParams.get('repoId') ?? undefined
        },
        lastEventId
      );
      return;
    }

    // ---- Identity & Principals ----
    if (method === 'GET' && pathname === '/api/v1/me') {
      sendJson(res, 200, {
        actor,
        visibleTenantCount: this.engine.projection.listVisibleTenants(actor).length,
        visibleGroupCount: this.engine.projection.listVisibleGroups(actor).length,
        visibleRepoCount: this.engine.projection.listVisibleRepos(actor).length
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/principals') {
      const all = Object.values(this.engine.projection.principals);
      const visible =
        actor.isSystemAdmin || this.auth.allowDevHeaderAuth
          ? all
          : all.filter((p) => p.principalId === actor.principalId);
      sendJson(res, 200, { principals: visible.sort((a, b) => a.principalId.localeCompare(b.principalId)) });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/principals') {
      const body = await readJsonBody(req, this.maxBodyBytes);
      const result = await this.engine.registerPrincipal(actor, body);
      sendJson(res, 201, result);
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/tokens') {
      const body = await readJsonBody(req, this.maxBodyBytes);
      const result = await this.engine.issueApiToken(actor, body);
      sendJson(res, 201, result);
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
        search: url.searchParams.get('search') ?? undefined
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
        const body = (await readJsonBody(req, this.maxBodyBytes)) as { intervalMs?: number };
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
        const body = (await readJsonBody(req, this.maxBodyBytes)) as { count?: number };
        const emitted = await this.simulator.emitBurst(typeof body.count === 'number' ? body.count : 6);
        sendJson(res, 200, { emitted });
        return;
      }
    }

    // ---- Tenants ----
    if (pathname === '/api/v1/tenants') {
      if (method === 'GET') {
        sendJson(res, 200, { tenants: this.engine.projection.listVisibleTenants(actor) });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes);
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
          sendJson(res, 200, {
            tenant,
            groups: this.engine.projection.listVisibleGroups(actor, tenantId)
          });
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req, this.maxBodyBytes);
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

      // /api/v1/tenants/:tenantId/members/:principalId
      if (segments[4] === 'members' && segments.length === 6) {
        const principalId = decodeSegment(segments[5]!);
        if (method === 'PUT') {
          const body = (await readJsonBody(req, this.maxBodyBytes)) as { role?: TenantRole };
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
          sendJson(res, 200, { groups: this.engine.projection.listVisibleGroups(actor, tenantId) });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, this.maxBodyBytes);
          const result = await this.engine.createGroup(actor, tenantId, body);
          sendJson(res, 201, result);
          return;
        }
      }
    }

    // ---- Groups ----
    if (pathname === '/api/v1/groups' && method === 'GET') {
      const tenantId = url.searchParams.get('tenantId') ?? undefined;
      sendJson(res, 200, { groups: this.engine.projection.listVisibleGroups(actor, tenantId) });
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
          const body = await readJsonBody(req, this.maxBodyBytes);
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
          const body = (await readJsonBody(req, this.maxBodyBytes)) as { role?: GroupRole };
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
          sendJson(res, 200, { repos: this.engine.projection.listVisibleRepos(actor, { groupId }) });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, this.maxBodyBytes);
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
        ownerId: url.searchParams.get('ownerId') ?? undefined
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
          const body = await readJsonBody(req, this.maxBodyBytes);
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

      if (segments[4] === 'transfer-ownership' && segments.length === 5 && method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes);
        const result = await this.engine.transferRepoOwnership(actor, repoId, body);
        sendJson(res, 200, result);
        return;
      }

      if (segments[4] === 'members' && segments.length === 6) {
        const principalId = decodeSegment(segments[5]!);
        if (method === 'PUT') {
          const body = (await readJsonBody(req, this.maxBodyBytes)) as { role?: RepoRole };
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
          const body = await readJsonBody(req, this.maxBodyBytes);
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
    const resolved = path.resolve(this.uiDir, cleanRel);
    const uiDirWithSep = this.uiDir.endsWith(path.sep) ? this.uiDir : this.uiDir + path.sep;

    if (resolved !== this.uiDir && !resolved.startsWith(uiDirWithSep)) {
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
      if (path.extname(cleanRel)) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Static asset not found.' } });
        return;
      }
      filePath = path.join(this.uiDir, 'index.html');
    }

    try {
      const data = await fsp.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.statusCode = 200;
      res.setHeader('Content-Type', STATIC_MIME_TYPES[ext] ?? 'application/octet-stream');
      res.setHeader(
        'Cache-Control',
        ext === '.html' || ext === '.js' || ext === '.mjs' || ext === '.css'
          ? 'no-cache'
          : 'public, max-age=60'
      );
      res.setHeader('Content-Length', data.length);
      if (headOnly) {
        res.end();
      } else {
        res.end(data);
      }
    } catch {
      sendJson(res, 404, { error: { code: 'UI_NOT_FOUND', message: 'Static UI asset not found.' } });
    }
  }
}
