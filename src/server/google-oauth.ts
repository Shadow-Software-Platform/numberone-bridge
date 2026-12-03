import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject
} from 'node:crypto';
import fsp from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { AuthenticatedPrincipal } from '../core/types.js';
import { BridgeError } from '../domain/commands.js';
import type { BridgeProjection } from '../projections/bridge-projection.js';

export const DEFAULT_ADMIN_EMAILS = ['onimurasame@gmail.com'] as const;

export const DEFAULT_GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const DEFAULT_GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const DEFAULT_GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const DEFAULT_GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'] as const;

const BROWSER_SESSION_COOKIE = 'n1b_session';
const FLOW_STATE_COOKIE = 'n1b_oauth_tx';
const FLOW_STATE_LIFETIME_SEC = 600; // 10 minutes

export const OAUTH_SESSION_COOKIE_NAME = BROWSER_SESSION_COOKIE;
export const OAUTH_TX_COOKIE_NAME = FLOW_STATE_COOKIE;

const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 3600; // 7 days
const MIN_SESSION_TTL_SECONDS = 300; // 5 minutes
const MAX_SESSION_TTL_SECONDS = 30 * 24 * 3600; // 30 days
const CLOCK_SKEW_SECONDS = 60;
const JWKS_DEFAULT_TTL_MS = 3_600_000; // 1 hour
const JWKS_MIN_TTL_MS = 60_000;
const JWKS_MAX_TTL_MS = 24 * 3_600_000;
const JWKS_FORCE_REFRESH_COOLDOWN_MS = 30_000;
const MAX_REVOKED_SESSIONS = 10_000;

export type CookieSecureMode = 'auto' | 'true' | 'false';
export type GoogleOAuthMode = 'gis' | 'oauth_code';

export interface GoogleOAuthConfig {
  clientId: string;
  /** Optional Client Secret. When omitted, Bridge runs in simplest Client-ID-only Google Identity Services (GIS) mode. */
  clientSecret?: string;
  redirectUri?: string;
  /** Admin emails granted `isSystemAdmin: true`. Defaults to `['onimurasame@gmail.com']`. */
  adminEmails?: string[];
  /** Optional allowlist of additional non-admin Google emails permitted to sign in. */
  allowedEmails?: string[];
  /** Optional allowlist of Google Workspace / email domains permitted to sign in. */
  allowedDomains?: string[];
  /** Allow any verified Google account to sign in as a standard RBAC-scoped principal (default: false). */
  allowAnyEmail?: boolean;
  /** Optional explicit HMAC session signing secret. If omitted, derived via HKDF from clientSecret or persisted 256-bit key in dataDir. */
  sessionSecret?: string;
  /** Session cookie lifetime in seconds (default: 604800 = 7 days). */
  sessionTtlSeconds?: number;
  /** Cookie `Secure` attribute policy: 'auto' (HTTPS-aware, default), 'true', or 'false'. */
  cookieSecure?: CookieSecureMode;
  /** Optional OIDC endpoint overrides (primarily for testing / enterprise OIDC proxies). */
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  jwksEndpoint?: string;
  allowedIssuers?: string[];
}

export interface OAuthSessionPayload {
  v: 1;
  sid: string;
  sub: string;
  principalId: string;
  email: string;
  displayName: string;
  picture?: string;
  iat: number;
  exp: number;
}

export interface OAuthTxPayload {
  v: 1;
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  redirectUri: string;
  exp: number;
}

export interface VerifiedGoogleIdentity {
  sub: string;
  email: string;
  emailVerified: true;
  displayName: string;
  picture?: string;
  hostedDomain?: string;
}

interface GoogleJwk {
  kid?: string;
  kty?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
}

interface CachedJwks {
  keysByKid: Map<string, KeyObject>;
  expiresAtMs: number;
  fetchedAtMs: number;
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function normalizeEmailList(emails?: string[]): string[] {
  if (!emails || emails.length === 0) return [];
  const out = new Set<string>();
  for (const item of emails) {
    const cleaned = normalizeEmail(item);
    if (cleaned && cleaned.includes('@') && !/\s/.test(cleaned)) {
      out.add(cleaned);
    }
  }
  return Array.from(out);
}

export function normalizeDomainList(domains?: string[]): string[] {
  if (!domains || domains.length === 0) return [];
  const out = new Set<string>();
  for (const item of domains) {
    const cleaned = item.trim().toLowerCase().replace(/^@+/, '');
    if (cleaned && /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(cleaned)) {
      out.add(cleaned);
    }
  }
  return Array.from(out);
}

export function emailToPrincipalId(email: string): string {
  const normalized = normalizeEmail(email);
  const safeLocal = normalized.replace(/[^a-zA-Z0-9:._@+-]/g, '_');
  const trimmed = safeLocal.length > 123 ? safeLocal.slice(0, 123) : safeLocal;
  return `user:${trimmed}`;
}

/**
 * Validates and normalizes an OAuth post-login redirect path strictly to a same-origin
 * relative path, rejecting protocol-relative URLs, backslashes, schemes, and control chars (CWE-601).
 */
export function sanitizeReturnTo(raw: string | null | undefined, basePath = ''): string {
  const fallback = basePath ? `${basePath}/` : '/';
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return fallback;
  // Reject protocol-relative (`//`), backslashes, and control characters
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return fallback;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, 'http://bridge.local');
  } catch {
    return fallback;
  }
  if (parsed.origin !== 'http://bridge.local') {
    return fallback;
  }
  // Never redirect back into /api/ endpoints to avoid loops
  const checkPath =
    basePath && parsed.pathname.startsWith(basePath)
      ? parsed.pathname.slice(basePath.length) || '/'
      : parsed.pathname;
  if (checkPath.startsWith('/api/')) {
    return fallback;
  }

  // Strip any transient authError param so a fresh login never replays an old error banner
  parsed.searchParams.delete('authError');

  // Reconstruct strictly from parsed pathname + search (never returning raw user input)
  const safePathname = parsed.pathname.startsWith('/') ? parsed.pathname : '/';
  if (basePath && safePathname !== basePath && !safePathname.startsWith(`${basePath}/`)) {
    return fallback;
  }
  const searchStr = parsed.searchParams.toString();
  return searchStr ? `${safePathname}?${searchStr}` : safePathname;
}

/**
 * Linear-time HTTP Cookie header parser backed by Map with zero ReDoS or prototype-pollution risk.
 */
export function parseCookieMap(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header || typeof header !== 'string') return out;

  const parts = header.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    if (!out.has(name)) {
      out.set(name, value);
    }
  }
  return out;
}

/**
 * Linear-time HTTP Cookie header parser returning a plain record view.
 */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  return Object.fromEntries(parseCookieMap(header));
}

function timingSafeStringEquals(a: string, b: string): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function formatCookieMaxAge(seconds: number): string {
  const clamped = Math.max(0, Math.min(MAX_SESSION_TTL_SECONDS, Math.floor(seconds)));
  if (clamped === 0) return '0';
  const digits = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
  let remaining = clamped;
  let out = '';
  while (remaining > 0) {
    const d = remaining % 10;
    remaining = (remaining - d) / 10;
    out = digits[d]! + out;
  }
  return out;
}

function serializeCookie(options: {
  name: string;
  value: string;
  path: string;
  maxAgeSeconds: number;
  secure: boolean;
  sameSite?: 'Lax' | 'Strict';
  httpOnly?: boolean;
}): string {
  const parts = [
    `${options.name}=${options.value}`,
    `Path=${options.path || '/'}`,
    `Max-Age=${formatCookieMaxAge(options.maxAgeSeconds)}`,
    `SameSite=${options.sameSite ?? 'Lax'}`
  ];
  if (options.maxAgeSeconds <= 0) {
    parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  }
  if (options.httpOnly !== false) {
    parts.push('HttpOnly');
  }
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function parseCacheControlMaxAgeMs(header: string | null): number {
  if (!header) return JWKS_DEFAULT_TTL_MS;
  const match = /\bmax-age=(\d+)\b/i.exec(header);
  if (!match?.[1]) return JWKS_DEFAULT_TTL_MS;
  const seconds = Number.parseInt(match[1], 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return JWKS_DEFAULT_TTL_MS;
  return Math.max(JWKS_MIN_TTL_MS, Math.min(JWKS_MAX_TTL_MS, seconds * 1000));
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as T;
  } catch {
    return null;
  }
}

/**
 * Enforces defense-in-depth CSRF verification (CWE-352) on state-changing requests
 * authenticated via HttpOnly session cookie (`SameSite=Lax` + Origin/Referer/Sec-Fetch-Site
 * + non-form Content-Type validation).
 */
export function assertCookieCsrfSafe(
  req: IncomingMessage,
  requestOrigin: string,
  allowedCorsOrigin?: string
): void {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;

  const allowedOrigins = new Set<string>([requestOrigin]);
  if (allowedCorsOrigin && allowedCorsOrigin !== '*') {
    try {
      allowedOrigins.add(new URL(allowedCorsOrigin).origin);
    } catch {
      // ignore malformed corsOrigin
    }
  }

  const secFetchSite =
    typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : '';
  const originHeader =
    typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  const refererHeader =
    typeof req.headers.referer === 'string' ? req.headers.referer.trim() : '';

  let verifiedOrigin: string | null = null;
  if (originHeader) {
    let parsedOrigin: string;
    try {
      parsedOrigin = new URL(originHeader).origin;
    } catch {
      throw new BridgeError(403, 'CSRF_REJECTED', 'Invalid Origin header on cookie-authenticated request.');
    }
    if (!allowedOrigins.has(parsedOrigin)) {
      throw new BridgeError(403, 'CSRF_REJECTED', 'Cross-origin state-changing request rejected.');
    }
    verifiedOrigin = parsedOrigin;
  } else if (refererHeader) {
    let parsedReferer: string;
    try {
      parsedReferer = new URL(refererHeader).origin;
    } catch {
      throw new BridgeError(403, 'CSRF_REJECTED', 'Invalid Referer header on cookie-authenticated request.');
    }
    if (!allowedOrigins.has(parsedReferer)) {
      throw new BridgeError(403, 'CSRF_REJECTED', 'Cross-origin Referer rejected.');
    }
  }

  if (secFetchSite === 'cross-site' && !verifiedOrigin) {
    throw new BridgeError(403, 'CSRF_REJECTED', 'Cross-site cookie-authenticated request rejected.');
  }

  // Block simple HTML <form>-submittable MIME types that bypass CORS preflight
  const rawContentType =
    typeof req.headers['content-type'] === 'string'
      ? req.headers['content-type'].split(';')[0]?.trim().toLowerCase() ?? ''
      : '';
  if (
    rawContentType === 'application/x-www-form-urlencoded' ||
    rawContentType === 'multipart/form-data' ||
    rawContentType === 'text/plain'
  ) {
    throw new BridgeError(
      403,
      'CSRF_REJECTED',
      'Form-encoded content type is not allowed for cookie-authenticated API mutations.'
    );
  }
}

/**
 * Zero-dependency Google OAuth 2.0 + OpenID Connect (OIDC) session manager for Number One Bridge.
 *
 * Security invariants (OWASP ASVS / CWE):
 *  - Authorization Code Flow with PKCE (`S256`), cryptographic `state`, and OIDC `nonce`.
 *  - Strict `RS256` ID-token signature verification against Google JWKS (rejects `none` / `HS256`).
 *  - Requires `email_verified === true` before accepting any identity or granting admin access.
 *  - Fail-closed access policy: `adminEmails` (default: `onimurasame@gmail.com`) are always allowed
 *    with `isSystemAdmin: true`; additional users require `allowedEmails`, `allowedDomains`,
 *    event-sourced principal registration, or explicit `allowAnyEmail: true`.
 *  - HKDF-SHA256 separated signing keys for short-lived single-use transaction cookies and
 *    HttpOnly `SameSite=Lax` session cookies, plus server-side `sid` revocation on logout.
 */
export class GoogleOAuthManager {
  public readonly clientId: string;
  private readonly clientSecret?: string;
  public readonly mode: GoogleOAuthMode;
  public readonly redirectUri?: string;
  public readonly adminEmails: ReadonlySet<string>;
  public readonly allowedEmails: ReadonlySet<string>;
  public readonly allowedDomains: ReadonlySet<string>;
  public readonly allowAnyEmail: boolean;
  public readonly sessionTtlSeconds: number;
  public readonly cookieSecure: CookieSecureMode;

  private readonly authorizationEndpoint: string;
  private readonly tokenEndpoint: string;
  private readonly jwksEndpoint: string;
  private readonly allowedIssuers: ReadonlySet<string>;
  private readonly hasExplicitSecretSource: boolean;

  private sessionKey: Buffer;
  private txKey: Buffer;

  private jwksCache: CachedJwks | null = null;
  private readonly revokedSessionIds = new Map<string, number>(); // sid -> expSec

  constructor(config: GoogleOAuthConfig) {
    const clientId = config.clientId?.trim();
    const clientSecret = config.clientSecret?.trim() || undefined;
    if (!clientId) {
      throw new Error('GoogleOAuthManager requires a non-empty clientId.');
    }

    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.mode = clientSecret ? 'oauth_code' : 'gis';
    this.redirectUri = config.redirectUri?.trim() || undefined;

    const normalizedAdmins = normalizeEmailList(
      config.adminEmails && config.adminEmails.length > 0
        ? config.adminEmails
        : [...DEFAULT_ADMIN_EMAILS]
    );
    this.adminEmails = new Set(
      normalizedAdmins.length > 0 ? normalizedAdmins : [...DEFAULT_ADMIN_EMAILS]
    );
    this.allowedEmails = new Set(normalizeEmailList(config.allowedEmails));
    this.allowedDomains = new Set(normalizeDomainList(config.allowedDomains));
    this.allowAnyEmail = Boolean(config.allowAnyEmail);

    const ttlRaw = config.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
    this.sessionTtlSeconds = Math.max(
      MIN_SESSION_TTL_SECONDS,
      Math.min(MAX_SESSION_TTL_SECONDS, Math.floor(ttlRaw))
    );
    this.cookieSecure = config.cookieSecure ?? 'auto';

    this.authorizationEndpoint = config.authorizationEndpoint ?? DEFAULT_GOOGLE_AUTH_URL;
    this.tokenEndpoint = config.tokenEndpoint ?? DEFAULT_GOOGLE_TOKEN_URL;
    this.jwksEndpoint = config.jwksEndpoint ?? DEFAULT_GOOGLE_JWKS_URL;
    this.allowedIssuers = new Set(config.allowedIssuers ?? [...DEFAULT_GOOGLE_ISSUERS]);

    const explicitIkm = config.sessionSecret?.trim() || this.clientSecret;
    this.hasExplicitSecretSource = Boolean(explicitIkm);
    const ikm = explicitIkm ? Buffer.from(explicitIkm, 'utf8') : randomBytes(32);
    const { sessionKey, txKey } = this.deriveKeys(ikm);
    this.sessionKey = sessionKey;
    this.txKey = txKey;
  }

  private deriveKeys(ikm: Buffer): { sessionKey: Buffer; txKey: Buffer } {
    const salt = Buffer.from(`n1-bridge-oauth:${this.clientId}`, 'utf8');
    return {
      sessionKey: Buffer.from(hkdfSync('sha256', ikm, salt, 'numberone-bridge:oauth-session:v1', 32)),
      txKey: Buffer.from(hkdfSync('sha256', ikm, salt, 'numberone-bridge:oauth-tx:v1', 32))
    };
  }

  /**
   * For Client-ID-only GIS mode (when neither `sessionSecret` nor `clientSecret` was provided),
   * persists a cryptographically random 256-bit secret key in `<dataDir>/.oauth-session.key`
   * (mode 0600, 100% async) so sessions survive restarts without ever deriving keys from public clientId.
   */
  public async ensureSessionKey(dataDir: string): Promise<void> {
    if (this.hasExplicitSecretSource || !dataDir) return;
    const keyPath = path.join(path.resolve(dataDir), '.oauth-session.key');
    await fsp.mkdir(path.dirname(keyPath), { recursive: true });
    let secretHex: string | null = null;
    try {
      const existing = (await fsp.readFile(keyPath, 'utf8')).trim();
      if (/^[0-9a-f]{64,}$/i.test(existing)) {
        secretHex = existing;
      }
    } catch {
      // Key file not created yet
    }
    if (!secretHex) {
      const fresh = randomBytes(32).toString('hex');
      try {
        await fsp.writeFile(keyPath, `${fresh}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        secretHex = fresh;
      } catch {
        // Concurrent creator wrote the key first; read it
        try {
          const raceExisting = (await fsp.readFile(keyPath, 'utf8')).trim();
          secretHex = /^[0-9a-f]{64,}$/i.test(raceExisting) ? raceExisting : fresh;
        } catch {
          secretHex = fresh;
        }
      }
    }
    const { sessionKey, txKey } = this.deriveKeys(Buffer.from(secretHex, 'hex'));
    this.sessionKey = sessionKey;
    this.txKey = txKey;
  }

  public hasRedirectFlow(): boolean {
    return Boolean(this.clientSecret);
  }

  public isAdminEmail(email: string, projection?: BridgeProjection): boolean {
    const normalized = normalizeEmail(email);
    if (this.adminEmails.has(normalized)) return true;
    if (projection) {
      const byId = projection.principals[emailToPrincipalId(normalized)];
      if (byId && byId.status !== 'deleted' && byId.isAdmin === true) {
        return true;
      }
      for (const principal of Object.values(projection.principals)) {
        if (
          principal.status !== 'deleted' &&
          principal.isAdmin === true &&
          principal.email &&
          normalizeEmail(principal.email) === normalized
        ) {
          return true;
        }
      }
    }
    return false;
  }

  public isEmailAuthorized(
    email: string,
    hostedDomain: string | undefined,
    projection?: BridgeProjection
  ): boolean {
    const normalized = normalizeEmail(email);
    if (!normalized || !normalized.includes('@')) return false;
    if (this.adminEmails.has(normalized)) return true;

    // If explicitly deleted in Settings Maintenance, deny access immediately
    if (projection) {
      const direct = projection.principals[emailToPrincipalId(normalized)];
      if (direct?.status === 'deleted') return false;
    }

    if (this.allowAnyEmail) return true;
    if (this.allowedEmails.has(normalized)) return true;

    const atIdx = normalized.lastIndexOf('@');
    const emailDomain = atIdx > 0 ? normalized.slice(atIdx + 1) : '';
    if (emailDomain && this.allowedDomains.size > 0) {
      if (hostedDomain) {
        const hdNorm = hostedDomain.trim().toLowerCase();
        if (this.allowedDomains.has(hdNorm) && emailDomain === hdNorm) {
          return true;
        }
      } else if (this.allowedDomains.has(emailDomain)) {
        return true;
      }
    }

    if (projection) {
      for (const principal of Object.values(projection.principals)) {
        if (
          principal.status !== 'deleted' &&
          principal.email &&
          normalizeEmail(principal.email) === normalized
        ) {
          return true;
        }
      }
    }

    return false;
  }

  public resolveCookieSecure(isHttps: boolean): boolean {
    if (this.cookieSecure === 'true') return true;
    if (this.cookieSecure === 'false') return false;
    return isHttps;
  }

  public resolveRedirectUri(requestOrigin: string, basePath: string): string {
    if (this.redirectUri) return this.redirectUri;
    return `${requestOrigin}${basePath}/api/v1/auth/google/callback`;
  }

  public createNonceCookie(options: {
    basePath: string;
    isHttps: boolean;
  }): { nonce: string; setCookieHeader: string } {
    const nonce = randomBytes(32).toString('base64url');
    const tx: OAuthTxPayload = {
      v: 1,
      state: 'gis',
      nonce,
      codeVerifier: 'gis',
      returnTo: options.basePath ? `${options.basePath}/` : '/',
      redirectUri: '',
      exp: Math.floor(Date.now() / 1000) + FLOW_STATE_LIFETIME_SEC
    };
    const sealedTx = this.sealEnvelope(tx, this.txKey);
    const setCookieHeader = serializeCookie({
      name: FLOW_STATE_COOKIE,
      value: sealedTx,
      path: options.basePath || '/',
      maxAgeSeconds: FLOW_STATE_LIFETIME_SEC,
      secure: this.resolveCookieSecure(options.isHttps),
      sameSite: 'Lax',
      httpOnly: true
    });
    return { nonce, setCookieHeader };
  }

  public createLoginTransaction(options: {
    requestOrigin: string;
    basePath: string;
    returnTo?: string | null;
    isHttps: boolean;
  }): { authorizationUrl: string; setCookieHeader: string } {
    if (!this.clientSecret) {
      throw new BridgeError(
        400,
        'OAUTH_REDIRECT_DISABLED',
        'Server-side OAuth redirect requires BRIDGE_GOOGLE_CLIENT_SECRET. Use Google Sign-In ID token flow (/api/v1/auth/google/id-token).'
      );
    }
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
    const redirectUri = this.resolveRedirectUri(options.requestOrigin, options.basePath);
    const returnTo = sanitizeReturnTo(options.returnTo, options.basePath);

    const tx: OAuthTxPayload = {
      v: 1,
      state,
      nonce,
      codeVerifier,
      returnTo,
      redirectUri,
      exp: Math.floor(Date.now() / 1000) + FLOW_STATE_LIFETIME_SEC
    };

    const sealedTx = this.sealEnvelope(tx, this.txKey);
    const setCookieHeader = serializeCookie({
      name: FLOW_STATE_COOKIE,
      value: sealedTx,
      path: options.basePath || '/',
      maxAgeSeconds: FLOW_STATE_LIFETIME_SEC,
      secure: this.resolveCookieSecure(options.isHttps),
      sameSite: 'Lax',
      httpOnly: true
    });

    const authUrl = new URL(this.authorizationEndpoint);
    authUrl.searchParams.set('client_id', this.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'openid email profile');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('prompt', 'select_account');

    // Only set Google `hd` hint when restricted exclusively to a single domain with no cross-domain admins/emails
    if (
      this.allowedDomains.size === 1 &&
      !this.allowAnyEmail &&
      this.allowedEmails.size === 0
    ) {
      const soleDomain = Array.from(this.allowedDomains)[0]!;
      const allAdminsInDomain = Array.from(this.adminEmails).every((e) => e.endsWith(`@${soleDomain}`));
      if (allAdminsInDomain) {
        authUrl.searchParams.set('hd', soleDomain);
      }
    }

    return {
      authorizationUrl: authUrl.toString(),
      setCookieHeader
    };
  }

  public clearTxCookieHeader(basePath: string, isHttps: boolean): string {
    return serializeCookie({
      name: FLOW_STATE_COOKIE,
      value: '',
      path: basePath || '/',
      maxAgeSeconds: 0,
      secure: this.resolveCookieSecure(isHttps),
      sameSite: 'Lax',
      httpOnly: true
    });
  }

  public clearSessionCookieHeader(basePath: string, isHttps: boolean): string {
    return serializeCookie({
      name: BROWSER_SESSION_COOKIE,
      value: '',
      path: basePath || '/',
      maxAgeSeconds: 0,
      secure: this.resolveCookieSecure(isHttps),
      sameSite: 'Lax',
      httpOnly: true
    });
  }

  public readTxCookie(req: IncomingMessage): OAuthTxPayload | null {
    const cookies = parseCookieMap(req.headers.cookie);
    const raw = cookies.get(FLOW_STATE_COOKIE);
    if (!raw) return null;
    const payload = this.openEnvelope<OAuthTxPayload>(raw, this.txKey);
    if (
      !payload ||
      payload.v !== 1 ||
      typeof payload.state !== 'string' ||
      typeof payload.nonce !== 'string' ||
      typeof payload.codeVerifier !== 'string' ||
      typeof payload.redirectUri !== 'string' ||
      typeof payload.returnTo !== 'string' ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }
    if (Math.floor(Date.now() / 1000) > payload.exp) {
      return null;
    }
    return payload;
  }

  public validateCallbackState(tx: OAuthTxPayload, providedState: string): boolean {
    return timingSafeStringEquals(tx.state, providedState);
  }

  public async exchangeCodeAndVerifyIdentity(
    code: string,
    tx: OAuthTxPayload
  ): Promise<VerifiedGoogleIdentity> {
    if (!this.clientSecret) {
      throw new BridgeError(
        400,
        'OAUTH_REDIRECT_DISABLED',
        'Server-side OAuth code exchange requires BRIDGE_GOOGLE_CLIENT_SECRET.'
      );
    }
    const form = new URLSearchParams({
      code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: tx.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: tx.codeVerifier
    });

    let tokenRes: Response;
    try {
      tokenRes = await fetch(this.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json'
        },
        body: form.toString(),
        signal: AbortSignal.timeout(10_000)
      });
    } catch {
      throw new BridgeError(502, 'OAUTH_EXCHANGE_FAILED', 'Could not reach Google OAuth token endpoint.');
    }

    if (!tokenRes.ok) {
      throw new BridgeError(401, 'OAUTH_EXCHANGE_FAILED', `Google OAuth token exchange failed (HTTP ${tokenRes.status}).`);
    }

    let tokenJson: Record<string, unknown>;
    try {
      tokenJson = (await tokenRes.json()) as Record<string, unknown>;
    } catch {
      throw new BridgeError(502, 'OAUTH_INVALID_RESPONSE', 'Google OAuth token endpoint returned malformed JSON.');
    }

    const idToken = typeof tokenJson.id_token === 'string' ? tokenJson.id_token : '';
    if (!idToken) {
      throw new BridgeError(401, 'OAUTH_MISSING_ID_TOKEN', 'Google OAuth response did not include an OIDC id_token.');
    }

    return this.verifyIdToken(idToken, tx.nonce);
  }

  public async verifyIdToken(idToken: string, expectedNonce?: string): Promise<VerifiedGoogleIdentity> {
    const parts = idToken.split('.');
    if (parts.length !== 3) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'Malformed OIDC ID token.');
    }

    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = decodeBase64UrlJson<{ alg?: unknown; kid?: unknown; typ?: unknown }>(headerB64);
    if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length === 0) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'Unsupported or invalid OIDC ID token header.');
    }

    if (!/^[A-Za-z0-9_-]+$/.test(sigB64)) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'Malformed OIDC ID token signature.');
    }

    const publicKey = await this.resolveJwksKey(header.kid);
    if (!publicKey) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'Unable to locate matching Google signing key.');
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
    const signatureBuf = Buffer.from(sigB64, 'base64url');
    const validSig = cryptoVerify('RSA-SHA256', signingInput, publicKey, signatureBuf);
    if (!validSig) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'OIDC ID token cryptographic signature verification failed.');
    }

    const claims = decodeBase64UrlJson<Record<string, unknown>>(payloadB64);
    if (!claims) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'Malformed OIDC ID token payload.');
    }

    const iss = typeof claims.iss === 'string' ? claims.iss : '';
    if (!this.allowedIssuers.has(iss)) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'Unexpected OIDC token issuer.');
    }

    const aud = claims.aud;
    const azp = typeof claims.azp === 'string' ? claims.azp : undefined;
    const audMatches =
      (typeof aud === 'string' && aud === this.clientId) ||
      (Array.isArray(aud) && aud.includes(this.clientId) && azp === this.clientId);
    if (!audMatches) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'OIDC ID token audience does not match client ID.');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const exp = typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? claims.exp : 0;
    const iat = typeof claims.iat === 'number' && Number.isFinite(claims.iat) ? claims.iat : 0;
    if (exp <= 0 || nowSec > exp + CLOCK_SKEW_SECONDS) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'OIDC ID token has expired.');
    }
    if (iat <= 0 || iat > nowSec + 300) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'OIDC ID token issued-at timestamp is invalid.');
    }
    if (typeof claims.nbf === 'number' && Number.isFinite(claims.nbf) && nowSec + CLOCK_SKEW_SECONDS < claims.nbf) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'OIDC ID token is not yet valid.');
    }

    if (expectedNonce !== undefined) {
      const nonce = typeof claims.nonce === 'string' ? claims.nonce : '';
      if (!timingSafeStringEquals(nonce, expectedNonce)) {
        throw new BridgeError(401, 'INVALID_ID_TOKEN', 'OIDC ID token nonce mismatch.');
      }
    }

    const sub = typeof claims.sub === 'string' ? claims.sub.trim() : '';
    const rawEmail = typeof claims.email === 'string' ? normalizeEmail(claims.email) : '';
    if (!sub || !rawEmail || !rawEmail.includes('@')) {
      throw new BridgeError(401, 'INVALID_ID_TOKEN', 'OIDC ID token is missing required subject or email.');
    }
    if (claims.email_verified !== true) {
      throw new BridgeError(403, 'EMAIL_NOT_VERIFIED', 'Google account email must be verified.');
    }

    const rawName = typeof claims.name === 'string' ? claims.name.trim() : '';
    const displayName = (rawName || rawEmail).slice(0, 120);
    const rawPicture = typeof claims.picture === 'string' ? claims.picture.trim() : '';
    const picture =
      rawPicture.startsWith('https://') && rawPicture.length <= 512 ? rawPicture : undefined;
    const hostedDomain =
      typeof claims.hd === 'string' && claims.hd.trim().length > 0
        ? claims.hd.trim().toLowerCase()
        : undefined;

    return {
      sub,
      email: rawEmail,
      emailVerified: true,
      displayName,
      picture,
      hostedDomain
    };
  }

  public createSessionCookie(
    identity: VerifiedGoogleIdentity,
    options: { basePath: string; isHttps: boolean; projection?: BridgeProjection }
  ): { session: OAuthSessionPayload; actor: AuthenticatedPrincipal; setCookieHeader: string } {
    const nowSec = Math.floor(Date.now() / 1000);
    const principalId = emailToPrincipalId(identity.email);
    const session: OAuthSessionPayload = {
      v: 1,
      sid: randomBytes(16).toString('base64url'),
      sub: identity.sub,
      principalId,
      email: identity.email,
      displayName: identity.displayName,
      ...(identity.picture ? { picture: identity.picture } : {}),
      iat: nowSec,
      exp: nowSec + this.sessionTtlSeconds
    };

    const sealed = this.sealEnvelope(session, this.sessionKey);
    const setCookieHeader = serializeCookie({
      name: BROWSER_SESSION_COOKIE,
      value: sealed,
      path: options.basePath || '/',
      maxAgeSeconds: this.sessionTtlSeconds,
      secure: this.resolveCookieSecure(options.isHttps),
      sameSite: 'Lax',
      httpOnly: true
    });

    const actor: AuthenticatedPrincipal = {
      principalId,
      displayName: identity.displayName,
      email: identity.email,
      ...(identity.picture ? { picture: identity.picture } : {}),
      isSystemAdmin: this.isAdminEmail(identity.email, options.projection),
      authMethod: 'google_oauth'
    };

    return { session, actor, setCookieHeader };
  }

  public hasSessionCookie(req: IncomingMessage): boolean {
    const cookies = parseCookieMap(req.headers.cookie);
    const raw = cookies.get(BROWSER_SESSION_COOKIE);
    return typeof raw === 'string' && raw.length > 0;
  }

  public verifySessionFromRequest(
    req: IncomingMessage,
    projection?: BridgeProjection
  ): AuthenticatedPrincipal | null {
    const session = this.readSessionPayload(req);
    if (!session) return null;

    if (this.isSessionRevoked(session.sid)) {
      return null;
    }

    const known = projection?.principals[session.principalId];
    const isBootstrapAdmin = this.adminEmails.has(normalizeEmail(session.email));
    if (known?.status === 'deleted' && !isBootstrapAdmin) {
      return null;
    }

    const isAdmin = this.isAdminEmail(session.email, projection);
    if (!isAdmin && !this.isEmailAuthorized(session.email, undefined, projection)) {
      return null;
    }

    return {
      principalId: session.principalId,
      displayName: known?.displayName ?? session.displayName,
      email: session.email,
      ...(session.picture ? { picture: session.picture } : {}),
      isSystemAdmin: isAdmin,
      authMethod: 'google_oauth'
    };
  }

  public revokeSessionFromRequest(req: IncomingMessage): void {
    const session = this.readSessionPayload(req);
    if (!session) return;
    this.pruneRevokedSessions();
    if (this.revokedSessionIds.size >= MAX_REVOKED_SESSIONS) {
      const oldestKey = this.revokedSessionIds.keys().next().value;
      if (oldestKey) this.revokedSessionIds.delete(oldestKey);
    }
    this.revokedSessionIds.set(session.sid, session.exp);
  }

  private readSessionPayload(req: IncomingMessage): OAuthSessionPayload | null {
    const cookies = parseCookieMap(req.headers.cookie);
    const raw = cookies.get(BROWSER_SESSION_COOKIE);
    if (!raw) return null;
    const payload = this.openEnvelope<OAuthSessionPayload>(raw, this.sessionKey);
    if (
      !payload ||
      payload.v !== 1 ||
      typeof payload.sid !== 'string' ||
      typeof payload.sub !== 'string' ||
      typeof payload.principalId !== 'string' ||
      typeof payload.email !== 'string' ||
      typeof payload.displayName !== 'string' ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec > payload.exp || payload.iat > nowSec + CLOCK_SKEW_SECONDS) {
      return null;
    }
    return payload;
  }

  private isSessionRevoked(sid: string): boolean {
    const exp = this.revokedSessionIds.get(sid);
    if (exp === undefined) return false;
    if (Math.floor(Date.now() / 1000) > exp) {
      this.revokedSessionIds.delete(sid);
      return false;
    }
    return true;
  }

  private pruneRevokedSessions(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [sid, exp] of this.revokedSessionIds.entries()) {
      if (nowSec > exp) {
        this.revokedSessionIds.delete(sid);
      }
    }
  }

  private sealEnvelope(payload: object, key: Buffer): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from('n1b-v2', 'ascii'));
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(payload), 'utf8'),
      cipher.final()
    ]);
    const tag = cipher.getAuthTag();
    return `v2.${iv.toString('base64url')}.${encrypted.toString('base64url')}.${tag.toString('base64url')}`;
  }

  private openEnvelope<T>(packed: string, key: Buffer): T | null {
    if (!packed || packed.length > 8192) return null;
    const parts = packed.split('.');
    if (parts.length !== 4 || parts[0] !== 'v2') return null;
    const [, ivSeg, ctSeg, tagSeg] = parts as [string, string, string, string];
    if (
      !ivSeg ||
      !ctSeg ||
      !tagSeg ||
      !/^[A-Za-z0-9_-]+$/.test(ivSeg) ||
      !/^[A-Za-z0-9_-]+$/.test(ctSeg) ||
      !/^[A-Za-z0-9_-]+$/.test(tagSeg)
    ) {
      return null;
    }
    try {
      const iv = Buffer.from(ivSeg, 'base64url');
      const ct = Buffer.from(ctSeg, 'base64url');
      const tag = Buffer.from(tagSeg, 'base64url');
      if (iv.length !== 12 || tag.length !== 16) return null;
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from('n1b-v2', 'ascii'));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(plaintext) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed as T;
    } catch {
      return null;
    }
  }

  private async resolveJwksKey(kid: string): Promise<KeyObject | null> {
    const nowMs = Date.now();
    if (this.jwksCache && nowMs < this.jwksCache.expiresAtMs) {
      const hit = this.jwksCache.keysByKid.get(kid);
      if (hit) return hit;
      // Unknown kid: allow a rate-limited refresh in case Google rotated signing keys
      if (nowMs - this.jwksCache.fetchedAtMs < JWKS_FORCE_REFRESH_COOLDOWN_MS) {
        return null;
      }
    }

    await this.refreshJwks();
    return this.jwksCache?.keysByKid.get(kid) ?? null;
  }

  private async refreshJwks(): Promise<void> {
    let res: Response;
    try {
      res = await fetch(this.jwksEndpoint, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000)
      });
    } catch {
      throw new BridgeError(502, 'OAUTH_JWKS_FAILED', 'Could not reach Google JWKS endpoint.');
    }

    if (!res.ok) {
      throw new BridgeError(502, 'OAUTH_JWKS_FAILED', `Google JWKS endpoint returned HTTP ${res.status}.`);
    }

    let body: { keys?: unknown };
    try {
      body = (await res.json()) as { keys?: unknown };
    } catch {
      throw new BridgeError(502, 'OAUTH_JWKS_FAILED', 'Google JWKS endpoint returned malformed JSON.');
    }

    if (!Array.isArray(body.keys)) {
      throw new BridgeError(502, 'OAUTH_JWKS_FAILED', 'Google JWKS payload missing keys array.');
    }

    const keysByKid = new Map<string, KeyObject>();
    for (const rawKey of body.keys) {
      if (!rawKey || typeof rawKey !== 'object') continue;
      const jwk = rawKey as GoogleJwk;
      if (jwk.kty !== 'RSA' || !jwk.kid || !jwk.n || !jwk.e) continue;
      if (jwk.use && jwk.use !== 'sig') continue;
      try {
        const keyObj = createPublicKey({
          key: { kty: 'RSA', n: jwk.n, e: jwk.e },
          format: 'jwk'
        });
        keysByKid.set(jwk.kid, keyObj);
      } catch {
        // Ignore malformed individual JWK entries
      }
    }

    const ttlMs = parseCacheControlMaxAgeMs(res.headers.get('cache-control'));
    const nowMs = Date.now();
    this.jwksCache = {
      keysByKid,
      fetchedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs
    };
  }
}
