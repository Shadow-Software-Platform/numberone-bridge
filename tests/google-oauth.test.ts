import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http, { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
import { redactSecrets } from '../src/core/redactor.js';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { resolveBridgeServiceConfig } from '../src/runtime/config.js';
import {
  DEFAULT_ADMIN_EMAILS,
  OAUTH_SESSION_COOKIE_NAME,
  OAUTH_TX_COOKIE_NAME,
  sanitizeReturnTo
} from '../src/server/google-oauth.js';
import { BridgeHttpServer } from '../src/server/http-server.js';

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];
const activeMockServers: Server[] = [];

interface MockIdentitySpec {
  sub?: string;
  email: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  hd?: string;
  iss?: string;
  aud?: string;
  expOffsetSec?: number;
  nonceOverride?: string;
  algOverride?: string;
  tamperSignature?: boolean;
}

class MockGoogleOidcProvider {
  public readonly kid = 'test-google-key-1';
  public readonly publicJwk: Record<string, unknown>;
  private readonly privateKey: crypto.KeyObject;
  private server: Server | null = null;
  public baseUrl = '';
  public nextIdentity: MockIdentitySpec = {
    sub: 'google-sub-onimurasame',
    email: 'onimurasame@gmail.com',
    email_verified: true,
    name: 'Onimurasame Admin',
    picture: 'https://lh3.googleusercontent.com/a/example'
  };
  private readonly issuedCodes = new Map<
    string,
    {
      clientId: string;
      redirectUri: string;
      nonce: string;
      codeChallenge: string;
      identity: MockIdentitySpec;
    }
  >();

  constructor() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.privateKey = privateKey;
    const exported = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
    this.publicJwk = {
      ...exported,
      kid: this.kid,
      use: 'sig',
      alg: 'RS256'
    };
  }

  public async listen(): Promise<string> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    activeMockServers.push(this.server);
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
    return this.baseUrl;
  }

  public signIdToken(spec: MockIdentitySpec, clientId: string, nonce: string): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = {
      alg: spec.algOverride ?? 'RS256',
      typ: 'JWT',
      kid: this.kid
    };
    const payload = {
      iss: spec.iss ?? 'https://accounts.google.com',
      aud: spec.aud ?? clientId,
      azp: spec.aud ?? clientId,
      sub: spec.sub ?? `sub-${spec.email}`,
      email: spec.email,
      email_verified: spec.email_verified ?? true,
      name: spec.name ?? spec.email,
      ...(spec.picture ? { picture: spec.picture } : {}),
      ...(spec.hd ? { hd: spec.hd } : {}),
      nonce: spec.nonceOverride ?? nonce,
      iat: nowSec - 5,
      exp: nowSec + (spec.expOffsetSec ?? 3600)
    };
    const headerB64 = Buffer.from(JSON.stringify(header)).toString('base64url');
    const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
    let sig = crypto.sign('RSA-SHA256', signingInput, this.privateKey);
    if (spec.tamperSignature) {
      sig = Buffer.from(sig);
      sig[0] = (sig[0] ?? 0) ^ 0xff;
    }
    return `${headerB64}.${payloadB64}.${sig.toString('base64url')}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.baseUrl);

    if (req.method === 'GET' && url.pathname === '/jwks') {
      const body = JSON.stringify({ keys: [this.publicJwk] });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.end(body);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/authorize') {
      const clientId = url.searchParams.get('client_id') ?? '';
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const nonce = url.searchParams.get('nonce') ?? '';
      const codeChallenge = url.searchParams.get('code_challenge') ?? '';
      const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? '';

      if (codeChallengeMethod !== 'S256' || !codeChallenge || !nonce || !state) {
        res.statusCode = 400;
        res.end('Missing PKCE/state/nonce');
        return;
      }

      const code = `mock_code_${crypto.randomBytes(12).toString('base64url')}`;
      this.issuedCodes.set(code, {
        clientId,
        redirectUri,
        nonce,
        codeChallenge,
        identity: { ...this.nextIdentity }
      });

      const cb = new URL(redirectUri);
      cb.searchParams.set('code', code);
      cb.searchParams.set('state', state);
      res.statusCode = 302;
      res.setHeader('Location', cb.toString());
      res.end();
      return;
    }

    if (req.method === 'POST' && url.pathname === '/token') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const code = params.get('code') ?? '';
      const codeVerifier = params.get('code_verifier') ?? '';
      const clientId = params.get('client_id') ?? '';
      const redirectUri = params.get('redirect_uri') ?? '';

      const record = this.issuedCodes.get(code);
      if (!record) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      this.issuedCodes.delete(code);

      const expectedChallenge = crypto
        .createHash('sha256')
        .update(codeVerifier, 'ascii')
        .digest('base64url');
      if (
        expectedChallenge !== record.codeChallenge ||
        clientId !== record.clientId ||
        redirectUri !== record.redirectUri
      ) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE verification failed' }));
        return;
      }

      const idToken = this.signIdToken(record.identity, clientId, record.nonce);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          access_token: 'ya29.mock_access_token_value_1234567890',
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: idToken
        })
      );
      return;
    }

    res.statusCode = 404;
    res.end('Not Found');
  }
}

function extractSetCookies(res: Response): string[] {
  const fn = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof fn === 'function') return fn.call(res.headers);
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function cookiePairFromSetCookies(setCookies: string[], name: string): string | null {
  for (const sc of setCookies) {
    const first = sc.split(';')[0]?.trim() ?? '';
    if (first.startsWith(`${name}=`)) {
      return first;
    }
  }
  return null;
}

async function performOAuthLogin(bridgeBaseUrl: string, returnTo?: string) {
  const loginUrl = returnTo
    ? `${bridgeBaseUrl}/api/v1/auth/google/login?returnTo=${encodeURIComponent(returnTo)}`
    : `${bridgeBaseUrl}/api/v1/auth/google/login`;
  const loginRes = await fetch(loginUrl, { redirect: 'manual' });
  expect(loginRes.status).toBe(302);
  const txCookies = extractSetCookies(loginRes);
  const txCookie = cookiePairFromSetCookies(txCookies, OAUTH_TX_COOKIE_NAME);
  expect(txCookie).toBeTruthy();

  const googleAuthUrl = loginRes.headers.get('location')!;
  const googleRes = await fetch(googleAuthUrl, { redirect: 'manual' });
  expect(googleRes.status).toBe(302);

  const callbackUrl = googleRes.headers.get('location')!;
  const callbackRes = await fetch(callbackUrl, {
    redirect: 'manual',
    headers: { Cookie: txCookie! }
  });
  return { loginRes, googleAuthUrl, callbackUrl, callbackRes, txCookie: txCookie! };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (activeMockServers.length > 0) {
    const srv = activeMockServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Google OAuth 2.0 / OIDC Authentication & Admin RBAC', () => {
  it('defaults adminEmails to onimurasame@gmail.com, validates partial config, sanitizes returnTo, and redacts Google secrets', async () => {
    expect(DEFAULT_ADMIN_EMAILS).toEqual(['onimurasame@gmail.com']);

    const resolved = await resolveBridgeServiceConfig({
      env: {
        BRIDGE_GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com',
        BRIDGE_GOOGLE_CLIENT_SECRET: 'GOCSPX-test_secret_12345678901234567890'
      }
    });
    expect(resolved.googleOAuth).toBeDefined();
    expect(resolved.googleOAuth?.adminEmails).toEqual(['onimurasame@gmail.com']);
    expect(resolved.googleOAuth?.allowAnyEmail).toBe(false);
    expect(resolved.googleOAuth?.cookieSecure).toBe('auto');

    // Simplest Client-ID-only GIS mode works WITHOUT a client secret
    const gisOnly = await resolveBridgeServiceConfig({
      env: {
        BRIDGE_GOOGLE_CLIENT_ID: 'only-client-id.apps.googleusercontent.com',
        BRIDGE_ADMIN_EMAIL: 'onimurasame@gmail.com'
      }
    });
    expect(gisOnly.googleOAuth).toBeDefined();
    expect(gisOnly.googleOAuth?.clientId).toBe('only-client-id.apps.googleusercontent.com');
    expect(gisOnly.googleOAuth?.clientSecret).toBeUndefined();
    expect(gisOnly.googleOAuth?.adminEmails).toEqual(['onimurasame@gmail.com']);

    // Setting client secret without client ID still fails fast
    await expect(
      resolveBridgeServiceConfig({
        env: { BRIDGE_GOOGLE_CLIENT_SECRET: 'GOCSPX-orphan-secret' }
      })
    ).rejects.toThrow(/BRIDGE_GOOGLE_CLIENT_ID/);

    // Explicit admin email list & allowlists override cleanly
    const custom = await resolveBridgeServiceConfig({
      env: {
        BRIDGE_GOOGLE_CLIENT_ID: 'cid',
        BRIDGE_GOOGLE_CLIENT_SECRET: 'csec',
        BRIDGE_ADMIN_EMAILS: 'ONIMURASAME@GMAIL.COM, OpsAdmin@Example.com',
        BRIDGE_GOOGLE_ALLOWED_EMAILS: 'reader@example.com',
        BRIDGE_GOOGLE_ALLOWED_DOMAINS: '@ShadowSoftware.dev'
      }
    });
    expect(custom.googleOAuth?.adminEmails).toEqual([
      'onimurasame@gmail.com',
      'opsadmin@example.com'
    ]);
    expect(custom.googleOAuth?.allowedEmails).toEqual(['reader@example.com']);
    expect(custom.googleOAuth?.allowedDomains).toEqual(['shadowsoftware.dev']);

    // Open-redirect defense (CWE-601)
    expect(sanitizeReturnTo('/dashboard?view=tenant')).toBe('/dashboard?view=tenant');
    expect(sanitizeReturnTo('/?authError=email_not_allowed&tab=1')).toBe('/?tab=1');
    expect(sanitizeReturnTo('https://evil.example/phish')).toBe('/');
    expect(sanitizeReturnTo('//evil.example/phish')).toBe('/');
    expect(sanitizeReturnTo('/\\evil.example')).toBe('/');
    expect(sanitizeReturnTo('/api/v1/auth/logout')).toBe('/');
    expect(sanitizeReturnTo('/other', '/bridge')).toBe('/bridge/');
    expect(sanitizeReturnTo('/bridge/streams', '/bridge')).toBe('/bridge/streams');

    // Secret redaction covers Google OAuth access tokens & client secrets
    expect(redactSecrets('token=ya29.a0AfH6SMC_abcdefghijklmnop123456')).toContain(
      '[REDACTED:GOOGLE_OAUTH_TOKEN]'
    );
    expect(redactSecrets('secret=GOCSPX-AbCdEfGhIjKlMnOpQrStUvWx')).toContain(
      '[REDACTED:GOOGLE_CLIENT_SECRET]'
    );
  });

  it('completes PKCE + RS256 JWKS OIDC flow granting onimurasame@gmail.com System Admin across REST, SSE, and revokes on logout', async () => {
    const provider = new MockGoogleOidcProvider();
    const providerUrl = await provider.listen();

    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-oauth-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: {
        adminToken: 'fallback-admin-tok',
        allowDevHeaderAuth: false,
        googleOAuth: {
          clientId: 'bridge-test-client.apps.googleusercontent.com',
          clientSecret: 'GOCSPX-bridge_test_secret_1234567890',
          authorizationEndpoint: `${providerUrl}/authorize`,
          tokenEndpoint: `${providerUrl}/token`,
          jwksEndpoint: `${providerUrl}/jwks`
        }
      }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    // Public endpoints expose googleOAuthEnabled cleanly
    const health = (await (await fetch(`${url}/api/v1/health`)).json()) as {
      features: { googleOAuthEnabled: boolean; devHeaderAuth: boolean };
    };
    expect(health.features.googleOAuthEnabled).toBe(true);
    expect(health.features.devHeaderAuth).toBe(false);

    const viewerCfg = await (await fetch(`${url}/viewer-config.js`)).text();
    expect(viewerCfg).toContain('"googleOAuthEnabled":true');

    const statusUnauth = (await (await fetch(`${url}/api/v1/auth/status`)).json()) as {
      authenticated: boolean;
      methods: { googleOAuth: { enabled: boolean } };
    };
    expect(statusUnauth.authenticated).toBe(false);
    expect(statusUnauth.methods.googleOAuth.enabled).toBe(true);

    // Unauthenticated API & SSE reject with 401
    expect((await fetch(`${url}/api/v1/me`)).status).toBe(401);
    expect((await fetch(`${url}/api/v1/sse`)).status).toBe(401);

    // Perform full Google OAuth login as onimurasame@gmail.com (default admin!)
    const { callbackRes } = await performOAuthLogin(url, '/?tab=live');
    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toBe('/?tab=live');

    const cbCookies = extractSetCookies(callbackRes);
    const sessionCookie = cookiePairFromSetCookies(cbCookies, OAUTH_SESSION_COOKIE_NAME);
    expect(sessionCookie).toBeTruthy();
    const sessionRawHeader = cbCookies.find((c) => c.startsWith(`${OAUTH_SESSION_COOKIE_NAME}=`))!;
    expect(sessionRawHeader).toContain('HttpOnly');
    expect(sessionRawHeader).toContain('SameSite=Lax');
    // Transaction cookie must be cleared immediately (Max-Age=0)
    const clearedTx = cbCookies.find((c) => c.startsWith(`${OAUTH_TX_COOKIE_NAME}=`))!;
    expect(clearedTx).toContain('Max-Age=0');

    // Verify /api/v1/me identifies onimurasame@gmail.com as System Admin via google_oauth
    const meRes = await fetch(`${url}/api/v1/me`, {
      headers: { Cookie: sessionCookie! }
    });
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as {
      actor: { principalId: string; email: string; isSystemAdmin: boolean; authMethod: string };
    };
    expect(meBody.actor.principalId).toBe('user:onimurasame@gmail.com');
    expect(meBody.actor.email).toBe('onimurasame@gmail.com');
    expect(meBody.actor.isSystemAdmin).toBe(true);
    expect(meBody.actor.authMethod).toBe('google_oauth');

    // Auto-registered in event-sourced projection (and idempotent on repeat login!)
    const seqAfterFirstLogin = engine.projection.lastSeq;
    expect(engine.projection.principals['user:onimurasame@gmail.com']?.email).toBe('onimurasame@gmail.com');
    const secondLogin = await performOAuthLogin(url);
    expect(secondLogin.callbackRes.status).toBe(302);
    expect(engine.projection.lastSeq).toBe(seqAfterFirstLogin);

    // Admin mutation via cookie succeeds with same-origin JSON
    const createTenantRes = await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: url,
        Cookie: sessionCookie!
      },
      body: JSON.stringify({ slug: 'admin-tenant', name: 'Admin Tenant' })
    });
    expect(createTenantRes.status).toBe(201);

    // System Admin only endpoint (/projections/rebuild) succeeds via Google OAuth cookie
    const rebuildRes = await fetch(`${url}/api/v1/projections/rebuild`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: url,
        Cookie: sessionCookie!
      },
      body: '{}'
    });
    expect(rebuildRes.status).toBe(200);

    // SSE connects with ONLY the HttpOnly session cookie (no Bearer token!)
    const sseController = new AbortController();
    const sseRes = await fetch(`${url}/api/v1/sse?groupBy=tenant`, {
      headers: { Accept: 'text/event-stream', Cookie: sessionCookie! },
      signal: sseController.signal
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    sseController.abort();
    expect(firstChunk).toContain('event: snapshot');
    expect(firstChunk).toContain('onimurasame@gmail.com');
    expect(firstChunk).toContain('"isSystemAdmin":true');
    expect(firstChunk).toContain('"authMethod":"google_oauth"');

    // CSRF protection blocks cross-site Origin, Sec-Fetch-Site: cross-site, and form MIME types
    const csrfOriginRes = await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.attacker.example',
        Cookie: sessionCookie!
      },
      body: JSON.stringify({ slug: 'csrf-1', name: 'CSRF 1' })
    });
    expect(csrfOriginRes.status).toBe(403);

    const csrfFetchSiteRes = await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
        Cookie: sessionCookie!
      },
      body: JSON.stringify({ slug: 'csrf-2', name: 'CSRF 2' })
    });
    expect(csrfFetchSiteRes.status).toBe(403);

    const csrfFormRes = await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: url,
        Cookie: sessionCookie!
      },
      body: 'slug=csrf-3&name=CSRF3'
    });
    expect(csrfFormRes.status).toBe(403);

    // Logout clears cookie AND revokes session server-side so replaying the old cookie fails with 401
    const logoutRes = await fetch(`${url}/api/v1/auth/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: url,
        Cookie: sessionCookie!
      },
      body: '{}'
    });
    expect(logoutRes.status).toBe(200);
    const logoutCookies = extractSetCookies(logoutRes);
    expect(logoutCookies.some((c) => c.startsWith(`${OAUTH_SESSION_COOKIE_NAME}=`) && c.includes('Max-Age=0'))).toBe(
      true
    );

    const afterLogoutMe = await fetch(`${url}/api/v1/me`, {
      headers: { Cookie: sessionCookie! }
    });
    expect(afterLogoutMe.status).toBe(401);

    // Fallback Bearer admin token continues working seamlessly alongside Google OAuth
    const bearerMe = await fetch(`${url}/api/v1/me`, {
      headers: { Authorization: 'Bearer fallback-admin-tok' }
    });
    expect(bearerMe.status).toBe(200);
  });

  it('rejects unauthorized emails, unverified emails, forged/expired JWTs, alg:none, and state/nonce tampering', async () => {
    const provider = new MockGoogleOidcProvider();
    const providerUrl = await provider.listen();

    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-oauth-sec-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: {
        allowDevHeaderAuth: false,
        googleOAuth: {
          clientId: 'sec-client.apps.googleusercontent.com',
          clientSecret: 'GOCSPX-sec_test_secret_0987654321',
          authorizationEndpoint: `${providerUrl}/authorize`,
          tokenEndpoint: `${providerUrl}/token`,
          jwksEndpoint: `${providerUrl}/jwks`
        }
      }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    // 1. Unknown Google account fails closed (default only allows admin onimurasame@gmail.com)
    provider.nextIdentity = {
      email: 'stranger@gmail.com',
      email_verified: true,
      name: 'Random Stranger'
    };
    const stranger = await performOAuthLogin(url);
    expect(stranger.callbackRes.status).toBe(302);
    expect(stranger.callbackRes.headers.get('location')).toBe('/?authError=email_not_allowed');
    const strangerSession = extractSetCookies(stranger.callbackRes).find((c) =>
      c.startsWith(`${OAUTH_SESSION_COOKIE_NAME}=`)
    );
    expect(strangerSession).toContain('Max-Age=0');

    // 2. Unverified email_verified=false is strictly rejected even for admin email
    provider.nextIdentity = {
      email: 'onimurasame@gmail.com',
      email_verified: false,
      name: 'Unverified Spoof'
    };
    const unverified = await performOAuthLogin(url);
    expect(unverified.callbackRes.status).toBe(403);

    // 3. Tampered RS256 signature rejected
    provider.nextIdentity = {
      email: 'onimurasame@gmail.com',
      email_verified: true,
      tamperSignature: true
    };
    expect((await performOAuthLogin(url)).callbackRes.status).toBe(401);

    // 4. alg=none attack rejected
    provider.nextIdentity = {
      email: 'onimurasame@gmail.com',
      email_verified: true,
      algOverride: 'none'
    };
    expect((await performOAuthLogin(url)).callbackRes.status).toBe(401);

    // 5. Wrong audience rejected
    provider.nextIdentity = {
      email: 'onimurasame@gmail.com',
      email_verified: true,
      aud: 'different-client.apps.googleusercontent.com'
    };
    expect((await performOAuthLogin(url)).callbackRes.status).toBe(401);

    // 6. Wrong issuer rejected
    provider.nextIdentity = {
      email: 'onimurasame@gmail.com',
      email_verified: true,
      iss: 'https://evil-idp.example.com'
    };
    expect((await performOAuthLogin(url)).callbackRes.status).toBe(401);

    // 7. Expired ID token rejected
    provider.nextIdentity = {
      email: 'onimurasame@gmail.com',
      email_verified: true,
      expOffsetSec: -600
    };
    expect((await performOAuthLogin(url)).callbackRes.status).toBe(401);

    // 8. Nonce mismatch rejected
    provider.nextIdentity = {
      email: 'onimurasame@gmail.com',
      email_verified: true,
      nonceOverride: 'wrong-nonce'
    };
    expect((await performOAuthLogin(url)).callbackRes.status).toBe(401);

    // 9. Missing / tampered state rejected with 400
    const badStateRes = await fetch(`${url}/api/v1/auth/google/callback?code=abc&state=forged`);
    expect(badStateRes.status).toBe(400);

    // 10. User cancelling Google consent redirects cleanly to authError=oauth_cancelled
    const cancelRes = await fetch(`${url}/api/v1/auth/google/callback?error=access_denied`, {
      redirect: 'manual'
    });
    expect(cancelRes.status).toBe(302);
    expect(cancelRes.headers.get('location')).toBe('/?authError=oauth_cancelled');
  });

  it('enforces non-admin RBAC scoping for allowedEmails/allowedDomains/registered principals and supports basePath', async () => {
    const provider = new MockGoogleOidcProvider();
    const providerUrl = await provider.listen();

    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-oauth-rbac-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      basePath: '/bridge',
      auth: {
        adminToken: 'rbac-admin-tok',
        allowDevHeaderAuth: false,
        googleOAuth: {
          clientId: 'rbac-client.apps.googleusercontent.com',
          clientSecret: 'GOCSPX-rbac_secret_12345678901234',
          allowedEmails: ['member@example.com'],
          allowedDomains: ['shadow.dev'],
          authorizationEndpoint: `${providerUrl}/authorize`,
          tokenEndpoint: `${providerUrl}/token`,
          jwksEndpoint: `${providerUrl}/jwks`
        }
      }
    });
    activeServers.push(server);
    const { url } = await server.listen(); // includes /bridge

    // Admin creates a private tenant
    const adminHdr = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer rbac-admin-tok'
    };
    const tRes = await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ slug: 'secret-corp', name: 'Secret Corp' })
    });
    expect(tRes.status).toBe(201);

    // Allowed non-admin email signs in under basePath /bridge
    provider.nextIdentity = {
      email: 'member@example.com',
      email_verified: true,
      name: 'Team Member'
    };
    const memberLogin = await performOAuthLogin(url, '/bridge/');
    expect(memberLogin.callbackRes.status).toBe(302);
    expect(memberLogin.callbackRes.headers.get('location')).toBe('/bridge/');

    const memberSetCookie = extractSetCookies(memberLogin.callbackRes).find((c) =>
      c.startsWith(`${OAUTH_SESSION_COOKIE_NAME}=`)
    )!;
    expect(memberSetCookie).toContain('Path=/bridge');
    const memberCookie = memberSetCookie.split(';')[0]!;

    const memberMe = (await (
      await fetch(`${url}/api/v1/me`, { headers: { Cookie: memberCookie } })
    ).json()) as {
      actor: { principalId: string; isSystemAdmin: boolean };
      visibleTenantCount: number;
    };
    expect(memberMe.actor.principalId).toBe('user:member@example.com');
    expect(memberMe.actor.isSystemAdmin).toBe(false);
    expect(memberMe.visibleTenantCount).toBe(0); // RBAC isolated!

    // Non-admin cannot invoke admin-only projection rebuild
    const origin = new URL(url).origin;
    const forbiddenRebuild = await fetch(`${url}/api/v1/projections/rebuild`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: origin,
        Cookie: memberCookie
      },
      body: '{}'
    });
    expect(forbiddenRebuild.status).toBe(403);

    // Domain-allowed user signs in with matching Workspace hd
    provider.nextIdentity = {
      email: 'dev@shadow.dev',
      email_verified: true,
      hd: 'shadow.dev',
      name: 'Shadow Dev'
    };
    const domainLogin = await performOAuthLogin(url);
    expect(domainLogin.callbackRes.status).toBe(302);
    expect(domainLogin.callbackRes.headers.get('location')).toBe('/bridge/');

    // Admin registers an external collaborator principal -> that email is now authorized to sign in
    await fetch(`${url}/api/v1/principals`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({
        principalId: 'user:invited@partner.org',
        displayName: 'Invited Partner',
        email: 'invited@partner.org'
      })
    });
    provider.nextIdentity = {
      email: 'invited@partner.org',
      email_verified: true,
      name: 'Invited Partner'
    };
    const invitedLogin = await performOAuthLogin(url);
    expect(invitedLogin.callbackRes.status).toBe(302);
    expect(invitedLogin.callbackRes.headers.get('location')).toBe('/bridge/');
  });

  it('ships Google OAuth configuration with default admin onimurasame@gmail.com in deployment templates and installers', async () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const [envExample, linuxInstaller, winInstaller, compose] = await Promise.all([
      fsp.readFile(path.join(repoRoot, '.env.example'), 'utf8'),
      fsp.readFile(path.join(repoRoot, 'deploy/linux/install-linux-service.sh'), 'utf8'),
      fsp.readFile(path.join(repoRoot, 'deploy/windows/install-windows-service.ps1'), 'utf8'),
      fsp.readFile(path.join(repoRoot, 'deploy/docker/docker-compose.yml'), 'utf8')
    ]);

    for (const content of [envExample, linuxInstaller, compose]) {
      expect(content).toContain('BRIDGE_GOOGLE_CLIENT_ID');
      expect(content).toContain('BRIDGE_GOOGLE_CLIENT_SECRET');
      expect(content).toContain('BRIDGE_ADMIN_EMAIL');
      expect(content).toContain('onimurasame@gmail.com');
    }
    expect(winInstaller).toContain('AdminEmail');
    expect(winInstaller).toContain('GoogleClientId');
    expect(winInstaller).toContain('GoogleClientSecret');
    expect(winInstaller).toContain('onimurasame@gmail.com');
    expect(winInstaller).toContain('Step 1 Error:');

    // Linux installer strictly requires Step 1 Admin Email when run non-interactively
    if (process.platform !== 'win32') {
      const fakeConfDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-inst-'));
      tempDirs.push(fakeConfDir);

      let missingFailed = false;
      try {
        await execFileAsync('bash', [path.join(repoRoot, 'deploy/linux/install-linux-service.sh')], {
          env: { PATH: process.env.PATH ?? '', CONF_DIR: fakeConfDir }
        });
      } catch (err) {
        missingFailed = true;
        const stderr = (err as { stderr?: string }).stderr ?? '';
        expect(stderr).toMatch(/Step 1.*BRIDGE_ADMIN_EMAIL/);
      }
      expect(missingFailed).toBe(true);

      let invalidFailed = false;
      try {
        await execFileAsync(
          'bash',
          [path.join(repoRoot, 'deploy/linux/install-linux-service.sh'), '--admin-email', 'not-an-email'],
          { env: { PATH: process.env.PATH ?? '', CONF_DIR: fakeConfDir } }
        );
      } catch (err) {
        invalidFailed = true;
        const stderr = (err as { stderr?: string }).stderr ?? '';
        expect(stderr).toMatch(/Step 1.*Invalid admin email/);
      }
      expect(invalidFailed).toBe(true);
    }
  });

  it('supports simplest Client-ID-only GIS OAuth (no clientSecret), persists session key across restarts, and enforces nonce & CSRF', async () => {
    const provider = new MockGoogleOidcProvider();
    const providerUrl = await provider.listen();
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-gis-'));
    tempDirs.push(dataDir);

    const clientId = 'gis-only-client.apps.googleusercontent.com';
    const startGisServer = async () => {
      const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
      const server = new BridgeHttpServer({
        engine,
        host: '127.0.0.1',
        port: 0,
        auth: {
          allowDevHeaderAuth: false,
          googleOAuth: {
            clientId,
            // Notice: NO clientSecret and NO sessionSecret!
            jwksEndpoint: `${providerUrl}/jwks`
          }
        }
      });
      activeServers.push(server);
      const addr = await server.listen();
      return { server, engine, url: addr.url };
    };

    const inst1 = await startGisServer();

    // 1. Persisted random 256-bit key exists in <dataDir>/.oauth-session.key
    const keyPath = path.join(dataDir, '.oauth-session.key');
    const persistedKey = (await fsp.readFile(keyPath, 'utf8')).trim();
    expect(persistedKey).toMatch(/^[0-9a-f]{64}$/);

    // 2. Auth status reports mode: 'gis' with nonceUrl + idTokenUrl and loginUrl: null
    const statusRes = await fetch(`${inst1.url}/api/v1/auth/status`);
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      methods: {
        googleOAuth: {
          enabled: boolean;
          mode: string;
          clientId: string;
          loginUrl: string | null;
          nonceUrl: string | null;
          idTokenUrl: string | null;
        };
      };
    };
    expect(statusBody.methods.googleOAuth.enabled).toBe(true);
    expect(statusBody.methods.googleOAuth.mode).toBe('gis');
    expect(statusBody.methods.googleOAuth.clientId).toBe(clientId);
    expect(statusBody.methods.googleOAuth.loginUrl).toBeNull();
    expect(statusBody.methods.googleOAuth.nonceUrl).toBe('/api/v1/auth/google/nonce');
    expect(statusBody.methods.googleOAuth.idTokenUrl).toBe('/api/v1/auth/google/id-token');

    // Redirect login endpoint cleanly indicates clientSecret is required for redirect flow
    const redirectDisabled = await fetch(`${inst1.url}/api/v1/auth/google/login`, { redirect: 'manual' });
    expect(redirectDisabled.status).toBe(400);

    // 3. Mint nonce cookie & verify ID token for default admin onimurasame@gmail.com
    const nonceRes = await fetch(`${inst1.url}/api/v1/auth/google/nonce`);
    expect(nonceRes.status).toBe(200);
    const { nonce } = (await nonceRes.json()) as { nonce: string };
    const txCookie = cookiePairFromSetCookies(extractSetCookies(nonceRes), OAUTH_TX_COOKIE_NAME);
    expect(txCookie).toBeTruthy();

    // Wrong nonce rejected fail-closed
    const badNonceJwt = provider.signIdToken(
      { email: 'onimurasame@gmail.com', email_verified: true, name: 'Oni Murasame' },
      clientId,
      'wrong-nonce'
    );
    const badNonceRes = await fetch(`${inst1.url}/api/v1/auth/google/id-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: new URL(inst1.url).origin,
        Cookie: txCookie!
      },
      body: JSON.stringify({ credential: badNonceJwt })
    });
    expect(badNonceRes.status).toBe(401);

    // Cross-origin CSRF rejected fail-closed
    const validJwt = provider.signIdToken(
      { email: 'onimurasame@gmail.com', email_verified: true, name: 'Oni Murasame' },
      clientId,
      nonce
    );
    const csrfRes = await fetch(`${inst1.url}/api/v1/auth/google/id-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
        Cookie: txCookie!
      },
      body: JSON.stringify({ credential: validJwt })
    });
    expect(csrfRes.status).toBe(403);

    // Valid GIS ID token login succeeds -> grants System Admin
    const okRes = await fetch(`${inst1.url}/api/v1/auth/google/id-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: new URL(inst1.url).origin,
        Cookie: txCookie!
      },
      body: JSON.stringify({ credential: validJwt })
    });
    expect(okRes.status).toBe(200);
    const sessionCookie = cookiePairFromSetCookies(extractSetCookies(okRes), OAUTH_SESSION_COOKIE_NAME);
    expect(sessionCookie).toBeTruthy();
    const okBody = (await okRes.json()) as {
      authenticated: boolean;
      actor: { principalId: string; isSystemAdmin: boolean; authMethod: string };
    };
    expect(okBody.authenticated).toBe(true);
    expect(okBody.actor.principalId).toBe('user:onimurasame@gmail.com');
    expect(okBody.actor.isSystemAdmin).toBe(true);
    expect(okBody.actor.authMethod).toBe('google_oauth');

    // 4. Restart server against the same dataDir -> existing session cookie stays valid!
    await inst1.server.close();
    activeServers.pop();
    const inst2 = await startGisServer();
    const meAfterRestart = await fetch(`${inst2.url}/api/v1/me`, {
      headers: { Cookie: sessionCookie! }
    });
    expect(meAfterRestart.status).toBe(200);
    const meBody = (await meAfterRestart.json()) as { actor: { principalId: string; isSystemAdmin: boolean } };
    expect(meBody.actor.principalId).toBe('user:onimurasame@gmail.com');
    expect(meBody.actor.isSystemAdmin).toBe(true);
  });

  it('supports Settings Maintenance CRUD for Users, promotes/demotes OAuth admins, revokes tokens on delete, and enforces Persistent Archived Category', async () => {
    const provider = new MockGoogleOidcProvider();
    const providerUrl = await provider.listen();
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-maint-'));
    tempDirs.push(dataDir);

    const clientId = 'maint-client.apps.googleusercontent.com';
    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: {
        allowDevHeaderAuth: false,
        googleOAuth: {
          clientId,
          jwksEndpoint: `${providerUrl}/jwks`
        }
      }
    });
    activeServers.push(server);
    const { url } = await server.listen();
    const origin = new URL(url).origin;

    const loginViaGis = async (email: string, name: string) => {
      const nRes = await fetch(`${url}/api/v1/auth/google/nonce`);
      const { nonce } = (await nRes.json()) as { nonce: string };
      const tx = cookiePairFromSetCookies(extractSetCookies(nRes), OAUTH_TX_COOKIE_NAME)!;
      const jwt = provider.signIdToken({ email, email_verified: true, name }, clientId, nonce);
      const res = await fetch(`${url}/api/v1/auth/google/id-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: tx },
        body: JSON.stringify({ credential: jwt })
      });
      return { res, cookie: cookiePairFromSetCookies(extractSetCookies(res), OAUTH_SESSION_COOKIE_NAME) };
    };

    // 1. Admin logs in via Google GIS
    const adminLogin = await loginViaGis('onimurasame@gmail.com', 'Oni Admin');
    expect(adminLogin.res.status).toBe(200);
    const adminCookie = adminLogin.cookie!;

    // Unknown user is blocked fail-closed BEFORE being added in Settings -> Maintenance
    const beforeAdd = await loginViaGis('teammate@example.com', 'Teammate');
    expect(beforeAdd.res.status).toBe(403);

    // 2. Admin adds Teammate via Settings Maintenance (/api/v1/users)
    const addUserRes = await fetch(`${url}/api/v1/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminCookie },
      body: JSON.stringify({
        displayName: 'Teammate One',
        email: 'teammate@example.com',
        kind: 'human',
        isAdmin: false
      })
    });
    expect(addUserRes.status).toBe(201);
    const addedUser = (await addUserRes.json()) as { principal: { principalId: string; isAdmin?: boolean } };
    expect(addedUser.principal.principalId).toBe('user:teammate@example.com');
    expect(addedUser.principal.isAdmin).toBe(false);

    // Teammate can now sign in via Google GIS as a non-admin
    const teammateLogin = await loginViaGis('teammate@example.com', 'Teammate One');
    expect(teammateLogin.res.status).toBe(200);
    const teammateCookie = teammateLogin.cookie!;
    const tmMe1 = (await fetch(`${url}/api/v1/me`, { headers: { Cookie: teammateCookie } }).then((r) =>
      r.json()
    )) as { actor: { isSystemAdmin: boolean } };
    expect(tmMe1.actor.isSystemAdmin).toBe(false);

    // Issue an API token for teammate so we verify atomic revocation on delete
    const tokRes = await fetch(`${url}/api/v1/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminCookie },
      body: JSON.stringify({ principalId: 'user:teammate@example.com', label: 'cli-test' })
    });
    expect(tokRes.status).toBe(201);
    const { rawToken } = (await tokRes.json()) as { rawToken: string };
    expect(
      (await fetch(`${url}/api/v1/me`, { headers: { Authorization: `Bearer ${rawToken}` } })).status
    ).toBe(200);

    // 3. Admin promotes Teammate to Admin via PATCH /api/v1/users/:id -> active OAuth session immediately gains isSystemAdmin!
    const patchUserRes = await fetch(
      `${url}/api/v1/users/${encodeURIComponent('user:teammate@example.com')}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminCookie },
        body: JSON.stringify({ displayName: 'Teammate Promoted', isAdmin: true })
      }
    );
    expect(patchUserRes.status).toBe(200);
    const tmMe2 = (await fetch(`${url}/api/v1/me`, { headers: { Cookie: teammateCookie } }).then((r) =>
      r.json()
    )) as { actor: { isSystemAdmin: boolean } };
    expect(tmMe2.actor.isSystemAdmin).toBe(true);

    // Self-delete and system:admin delete are rejected (409)
    expect(
      (
        await fetch(`${url}/api/v1/users/${encodeURIComponent('user:onimurasame@gmail.com')}`, {
          method: 'DELETE',
          headers: { Origin: origin, Cookie: adminCookie }
        })
      ).status
    ).toBe(409);
    expect(
      (
        await fetch(`${url}/api/v1/users/${encodeURIComponent('system:admin')}`, {
          method: 'DELETE',
          headers: { Origin: origin, Cookie: adminCookie }
        })
      ).status
    ).toBe(409);

    // 4. Admin deletes Teammate -> OAuth cookie immediately rejected, API token revoked, removed from active list!
    const delUserRes = await fetch(
      `${url}/api/v1/users/${encodeURIComponent('user:teammate@example.com')}`,
      {
        method: 'DELETE',
        headers: { Origin: origin, Cookie: adminCookie }
      }
    );
    expect(delUserRes.status).toBe(200);
    expect((await fetch(`${url}/api/v1/me`, { headers: { Cookie: teammateCookie } })).status).toBe(401);
    expect(
      (await fetch(`${url}/api/v1/me`, { headers: { Authorization: `Bearer ${rawToken}` } })).status
    ).toBe(401);
    const reloginDeleted = await loginViaGis('teammate@example.com', 'Teammate One');
    expect(reloginDeleted.res.status).toBe(403);

    // 5. Persistent 'Archived' Category lifecycle
    const createTenantRes = await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminCookie },
      body: JSON.stringify({ slug: 'acme-ops', name: 'Acme Ops' })
    });
    expect(createTenantRes.status).toBe(201);
    const createdTenant = (await createTenantRes.json()) as {
      tenant: { tenantId: string };
      archivedGroup: { groupId: string; name: string; slug: string; systemCategory?: string };
    };
    expect(createdTenant.archivedGroup.name).toBe('Archived');
    expect(createdTenant.archivedGroup.slug).toBe('archived');
    expect(createdTenant.archivedGroup.systemCategory).toBe('archived');
    const archivedGroupId = createdTenant.archivedGroup.groupId;

    // Cannot delete or rename persistent Archived category (409 SYSTEM_CATEGORY_PROTECTED)
    const delArchRes = await fetch(`${url}/api/v1/groups/${encodeURIComponent(archivedGroupId)}`, {
      method: 'DELETE',
      headers: { Origin: origin, Cookie: adminCookie }
    });
    expect(delArchRes.status).toBe(409);
    const renameArchRes = await fetch(`${url}/api/v1/groups/${encodeURIComponent(archivedGroupId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminCookie },
      body: JSON.stringify({ name: 'Renamed' })
    });
    expect(renameArchRes.status).toBe(409);

    // Create an active category + two streams; move one stream into persistent Archived
    const activeCat = (await fetch(
      `${url}/api/v1/tenants/${encodeURIComponent(createdTenant.tenant.tenantId)}/groups`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminCookie },
        body: JSON.stringify({ slug: 'active-work', name: 'Active Work' })
      }
    ).then((r) => r.json())) as { group: { groupId: string } };

    const repoKeep = (await fetch(
      `${url}/api/v1/groups/${encodeURIComponent(activeCat.group.groupId)}/repos`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminCookie },
        body: JSON.stringify({ slug: 'keep-stream', name: 'Keep Stream' })
      }
    ).then((r) => r.json())) as { repo: { repoId: string } };

    const repoHide = (await fetch(
      `${url}/api/v1/groups/${encodeURIComponent(activeCat.group.groupId)}/repos`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminCookie },
        body: JSON.stringify({ slug: 'old-stream', name: 'Old Unused Stream' })
      }
    ).then((r) => r.json())) as { repo: { repoId: string } };

    // Move Old Unused Stream into persistent Archived category
    const moveRes = await fetch(`${url}/api/v1/repos/${encodeURIComponent(repoHide.repo.repoId)}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminCookie },
      body: JSON.stringify({ targetGroupId: archivedGroupId })
    });
    expect(moveRes.status).toBe(200);

    // Default GET /api/v1/aggregations hides the archived stream & Archived category
    const aggDefault = (await fetch(`${url}/api/v1/aggregations?groupBy=tenant`, {
      headers: { Cookie: adminCookie }
    }).then((r) => r.json())) as { totals: { streamCount: number }; buckets: Array<{ streams: Array<{ repoId: string }> }> };
    expect(aggDefault.totals.streamCount).toBe(1);
    expect(aggDefault.buckets[0]?.streams.map((s) => s.repoId)).toEqual([repoKeep.repo.repoId]);

    // ?includeArchived=true reveals the hidden archived stream
    const aggAll = (await fetch(`${url}/api/v1/aggregations?groupBy=tenant&includeArchived=true`, {
      headers: { Cookie: adminCookie }
    }).then((r) => r.json())) as { totals: { streamCount: number } };
    expect(aggAll.totals.streamCount).toBe(2);
  });

  it('enforces Step 1 required admin email in n1-bridge setup CLI and writes valid Client-ID-only config', async () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const cliDist = path.join(repoRoot, 'dist/cli.js');
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-setup-'));
    tempDirs.push(tmpDir);
    const outCfg = path.join(tmpDir, 'bridge.config.json');

    // Without --admin-email in non-interactive mode -> fails at Step 1
    let failedMissing = false;
    try {
      await execFileAsync(process.execPath, [cliDist, 'setup', '--non-interactive', '--output', outCfg], {
        env: { PATH: process.env.PATH ?? '' }
      });
    } catch (err) {
      failedMissing = true;
      expect((err as { stderr?: string }).stderr ?? '').toMatch(/Step 1 Error: Admin email is required/);
    }
    expect(failedMissing).toBe(true);

    // With Step 1 --admin-email + Step 2 --google-client-id -> writes valid config loaded cleanly in GIS mode
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        cliDist,
        'setup',
        '--non-interactive',
        '--admin-email',
        'onimurasame@gmail.com',
        '--google-client-id',
        'wizard-cid.apps.googleusercontent.com',
        '--output',
        outCfg
      ],
      { env: { PATH: process.env.PATH ?? '' } }
    );
    expect(stdout).toContain('onimurasame@gmail.com');
    expect(stdout).toContain('Client ID only');

    const resolved = await resolveBridgeServiceConfig({
      flags: { config: outCfg },
      env: {}
    });
    expect(resolved.googleOAuth?.clientId).toBe('wizard-cid.apps.googleusercontent.com');
    expect(resolved.googleOAuth?.clientSecret).toBeUndefined();
    expect(resolved.googleOAuth?.adminEmails).toEqual(['onimurasame@gmail.com']);
  });
});
