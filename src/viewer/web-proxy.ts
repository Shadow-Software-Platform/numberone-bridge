import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import http, { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BRIDGE_PORT, VIEWER_PRODUCT_NAME, stripTrailingSlashes } from '../runtime/config.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_DIR = path.resolve(MODULE_DIR, '../../ui');
const DEFAULT_UI_VENDOR_DIR = path.resolve(MODULE_DIR, '../../dist/ui-vendor');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

export interface BridgeViewerWebProxyOptions {
  targetBridgeUrl: string;
  listenHost?: string;
  listenPort?: number;
  token?: string;
  principal?: string;
  uiDir?: string;
  version?: string;
}

/**
 * Lightweight standalone local HTTP server + unbuffered SSE pass-through proxy
 * for `bridge-main-viewer` on Windows and Linux workstations.
 *
 * Allows operators to run `bridge-main-viewer --web --url https://remote-bridge:8080`
 * locally without CORS friction or exposing bearer tokens in browser URLs.
 */
export class BridgeViewerWebProxy {
  private readonly targetBridgeUrl: string;
  private readonly listenHost: string;
  private readonly listenPort: number;
  private readonly token?: string;
  private readonly principal?: string;
  private readonly uiDir: string;
  private readonly version: string;

  private server: Server | null = null;
  private boundAddress: { host: string; port: number; url: string } | null = null;

  constructor(options: BridgeViewerWebProxyOptions) {
    this.targetBridgeUrl = stripTrailingSlashes(options.targetBridgeUrl.trim());
    this.listenHost = options.listenHost ?? '127.0.0.1';
    this.listenPort = options.listenPort ?? 0;
    this.token = options.token;
    this.principal = options.principal;
    this.uiDir = path.resolve(options.uiDir ?? DEFAULT_UI_DIR);
    this.version = options.version ?? '0.3.0';
  }

  public getAddress(): { host: string; port: number; url: string } | null {
    return this.boundAddress;
  }

  public async listen(): Promise<{ host: string; port: number; url: string }> {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const srv = this.server!;
      srv.once('error', reject);
      srv.listen(this.listenPort, this.listenHost, () => {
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
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    this.boundAddress = null;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

    if (parsedUrl.pathname.startsWith('/api/v1')) {
      await this.proxyApiRequest(method, parsedUrl, req, res);
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      if (parsedUrl.pathname === '/viewer-config.js') {
        const cfg = JSON.stringify({
          viewerName: VIEWER_PRODUCT_NAME,
          version: this.version,
          basePath: '',
          platform: 'standalone-viewer-proxy',
          defaultPort: DEFAULT_BRIDGE_PORT,
          proxiedTargetUrl: this.targetBridgeUrl,
          proxyManagedAuth: Boolean(this.token)
        });
        const body = `window.__BRIDGE_MAIN_VIEWER_CONFIG__ = Object.freeze(${cfg});\n`;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
        res.end(method === 'HEAD' ? undefined : body);
        return;
      }

      await this.serveStaticAsset(parsedUrl.pathname, method === 'HEAD', res);
      return;
    }

    res.statusCode = 405;
    res.end('Method Not Allowed');
  }

  private async proxyApiRequest(
    method: string,
    parsedUrl: URL,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const upstreamUrl = `${this.targetBridgeUrl}${parsedUrl.pathname}${parsedUrl.search}`;
    const headers: Record<string, string> = {};

    for (const key of [
      'accept',
      'content-type',
      'content-encoding',
      'cookie',
      'last-event-id',
      'authorization',
      'x-bridge-principal',
      'x-requested-with',
      'origin',
      'referer',
      'sec-fetch-site'
    ]) {
      const val = req.headers[key];
      if (typeof val === 'string' && val.length > 0) {
        headers[key] = val;
      }
    }
    if (typeof req.headers.host === 'string' && req.headers.host.length > 0) {
      headers['x-forwarded-host'] = req.headers.host;
      headers['x-forwarded-proto'] = 'http';
    }

    if (this.token && !headers.authorization) {
      headers.authorization = `Bearer ${this.token}`;
    } else if (this.principal && !headers['x-bridge-principal'] && !headers.authorization && !headers.cookie) {
      headers['x-bridge-principal'] = this.principal;
    }

    let bodyBuf: Buffer | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    }

    const abortController = new AbortController();
    req.on('close', () => abortController.abort());

    try {
      const upstream = await fetch(upstreamUrl, {
        method,
        headers,
        body: bodyBuf ? new Uint8Array(bodyBuf) : undefined,
        redirect: 'manual',
        signal: abortController.signal
      });

      res.statusCode = upstream.status;
      const contentType = upstream.headers.get('content-type');
      if (contentType) res.setHeader('Content-Type', contentType);
      const location = upstream.headers.get('location');
      if (location) res.setHeader('Location', location);

      const getSetCookie = (upstream.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
      const setCookies =
        typeof getSetCookie === 'function'
          ? getSetCookie.call(upstream.headers)
          : upstream.headers.get('set-cookie')
            ? [upstream.headers.get('set-cookie')!]
            : [];
      if (setCookies.length > 0) {
        res.setHeader('Set-Cookie', setCookies);
      }

      const isSse = contentType?.includes('text/event-stream');
      if (isSse) {
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
      } else {
        res.setHeader('Cache-Control', 'no-store');
      }

      if (!upstream.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (abortController.signal.aborted || res.writableEnded) return;
      const payload = JSON.stringify({
        error: {
          code: 'UPSTREAM_UNREACHABLE',
          message: `bridge-main-viewer proxy could not reach ${this.targetBridgeUrl}: ${err instanceof Error ? err.message : String(err)}`
        }
      });
      res.statusCode = 502;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
      res.end(payload);
    }
  }

  private async serveStaticAsset(requestPath: string, headOnly: boolean, res: ServerResponse): Promise<void> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(requestPath);
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }
    if (decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').includes('..')) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    const cleanRel = decoded === '/' || decoded === '/bridge-main-viewer' ? 'index.html' : decoded.replace(/^\/+/, '');
    let baseDir = this.uiDir;
    let relUnderBase = cleanRel;
    if (cleanRel.startsWith('vendor/')) {
      baseDir = DEFAULT_UI_VENDOR_DIR;
      relUnderBase = cleanRel.slice('vendor/'.length);
    }
    let filePath = path.resolve(baseDir, relUnderBase);
    const baseDirWithSep = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
    if (filePath !== baseDir && !filePath.startsWith(baseDirWithSep)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    try {
      const stat = await fsp.stat(filePath);
      if (stat.isDirectory()) filePath = path.join(filePath, 'index.html');
    } catch {
      if (path.extname(relUnderBase) || baseDir !== this.uiDir) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      filePath = path.join(this.uiDir, 'index.html');
    }

    try {
      const data = await fsp.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Content-Length', data.length);
      res.end(headOnly ? undefined : data);
    } catch {
      res.statusCode = 404;
      res.end('Not Found');
    }
  }
}

/**
 * Validates that a viewer launch URL is strictly http: or https: with no shell
 * metacharacters or control characters before passing to an OS launcher.
 */
export function validateLaunchUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0"'&|<>^%!]/.test(trimmed)) {
    throw new Error('Refusing to launch browser with unsafe URL characters.');
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported viewer URL scheme "${parsed.protocol}"; expected http: or https:.`);
  }
  return parsed.href;
}

/**
 * Opens `bridge-main-viewer` in the OS browser or Chromium/Edge frameless app window
 * on Windows, Linux, or macOS without shell invocation or blocking the parent process.
 */
export function launchBrowserOrAppWindow(
  url: string,
  options: { appWindow?: boolean; platform?: NodeJS.Platform } = {}
): { launched: boolean; command: string } {
  const platform = options.platform ?? process.platform;
  const appWindow = Boolean(options.appWindow);

  let safeUrl: string;
  try {
    safeUrl = validateLaunchUrl(url);
  } catch {
    return { launched: false, command: '' };
  }

  try {
    if (platform === 'win32') {
      if (appWindow) {
        const child = spawn('msedge.exe', [`--app=${safeUrl}`], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          shell: false
        });
        child.unref();
        return { launched: true, command: `msedge.exe --app=${safeUrl}` };
      }
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        shell: false
      });
      child.unref();
      return { launched: true, command: `rundll32.exe url.dll,FileProtocolHandler ${safeUrl}` };
    }

    if (platform === 'darwin') {
      const child = spawn('open', [safeUrl], { detached: true, stdio: 'ignore', shell: false });
      child.unref();
      return { launched: true, command: `open ${safeUrl}` };
    }

    // Linux desktop launcher
    const cmd = appWindow ? 'chromium' : 'xdg-open';
    const args = appWindow ? [`--app=${safeUrl}`] : [safeUrl];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', shell: false });
    child.unref();
    return { launched: true, command: `${cmd} ${args.join(' ')}` };
  } catch {
    return { launched: false, command: '' };
  }
}
