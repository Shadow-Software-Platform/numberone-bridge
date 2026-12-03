import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify
} from 'node:crypto';
import fsp from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { verifyPassword } from '../core/password.js';
import { AuthenticatedPrincipal, DeviceKeyRecord, PrincipalRecord } from '../core/types.js';
import { BridgeError } from '../domain/commands.js';
import type { BridgeProjection } from '../projections/bridge-projection.js';
import {
  CookieSecureMode,
  DEFAULT_ADMIN_EMAILS,
  normalizeEmail,
  normalizeEmailList,
  parseCookieMap
} from './google-oauth.js';

const LOCAL_BROWSER_COOKIE = 'n1b_local_session';
const DEVICE_CHALLENGE_COOKIE = 'n1b_dkey_chal';

export const LOCAL_SESSION_COOKIE_NAME = LOCAL_BROWSER_COOKIE;
export const DEVICE_CHALLENGE_COOKIE_NAME = DEVICE_CHALLENGE_COOKIE;

const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 3600; // 7 days
const MIN_SESSION_TTL_SECONDS = 300;
const MAX_SESSION_TTL_SECONDS = 30 * 24 * 3600; // 30 days
const DEVICE_CHALLENGE_TTL_SECONDS = 90;
const MAX_REVOKED_SESSIONS = 10_000;
const MAX_USED_CHALLENGES = 10_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_FAILURES = 10;

export interface VerifiedLocalIdentity {
  principalId: string;
  displayName: string;
  email?: string;
  isAdmin?: boolean;
}

export interface LocalAuthConfig {
  /** Admin emails granted `isSystemAdmin: true`. Defaults to `['onimurasame@gmail.com']`. */
  adminEmails?: string[];
  /** Optional plaintext bootstrap admin password (hashed asynchronously with scrypt on startup if no password exists yet). */
  adminPassword?: string;
  /** Optional pre-hashed scrypt bootstrap admin password (`scrypt$...`). */
  adminPasswordHash?: string;
  /** Optional explicit AEAD session signing secret; when omitted, persisted async at `<dataDir>/.local-session.key` (0600). */
  sessionSecret?: string;
  /** Session cookie lifetime in seconds (default: 7 days, capped at 30 days). */
  sessionTtlSeconds?: number;
  /** Cookie `Secure` attribute policy: 'auto' (HTTPS-aware, default), 'true', or 'false'. */
  cookieSecure?: CookieSecureMode;
}

export interface LocalSessionPayload {
  v: 1;
  sid: string;
  principalId: string;
  email?: string;
  displayName: string;
  authMethod: 'local_password' | 'device_key';
  deviceKeyId?: string;
  iat: number;
  exp: number;
}

interface DeviceChallengePayload {
  v: 1;
  cid: string;
  keyId: string;
  challenge: string;
  exp: number;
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

function toVerifiedIdentity(principal: PrincipalRecord): VerifiedLocalIdentity {
  return {
    principalId: principal.principalId,
    displayName: principal.displayName || principal.principalId,
    ...(principal.email ? { email: principal.email } : {}),
    isAdmin: principal.isAdmin === true
  };
}

/**
 * Zero-dependency, 100% local Email + Password and Device Security Key authentication manager.
 *
 * Security invariants:
 *  - Zero cloud dependencies, zero third-party OAuth required.
 *  - Passwords hashed with Node.js native async `scrypt` (random salt + `timingSafeEqual`).
 *  - Device Security Keys support:
 *      1. Non-extractable WebCrypto ECDSA P-256 keys stored in browser IndexedDB verified via
 *         single-use cryptographic challenge-response (`POST /api/v1/auth/device-key/challenge` + `verify`).
 *      2. Portable 256-bit `n1b_dkey_...` secret keys stored strictly as SHA-256 hashes on Bridge
 *         (for plain LAN HTTP fallback or downloadable `.n1b-device-key.json` files).
 *  - HKDF-SHA256 separated keys for HttpOnly `SameSite=Lax` sessions and single-use challenges,
 *    persisted asynchronously at `<dataDir>/.local-session.key` (mode `0600`) so logins survive restarts.
 *  - Sliding-window rate limiting on login/verification attempts and instant session revocation on logout.
 */
export class LocalAuthManager {
  public readonly adminEmails: ReadonlySet<string>;
  public readonly primaryAdminEmail: string;
  public readonly bootstrapPassword?: string;
  public readonly bootstrapPasswordHash?: string;
  public readonly sessionTtlSeconds: number;
  public readonly cookieSecure: CookieSecureMode;

  private readonly hasExplicitSecretSource: boolean;
  private sessionKey: Buffer;
  private challengeKey: Buffer;

  private readonly revokedSessionIds = new Map<string, number>(); // sid -> expSec
  private readonly usedChallengeIds = new Map<string, number>(); // cid -> expSec
  private readonly failureBuckets = new Map<string, number[]>(); // rateKey -> failure timestamps (ms)

  constructor(config: LocalAuthConfig = {}) {
    const normalizedAdmins = normalizeEmailList(
      config.adminEmails && config.adminEmails.length > 0
        ? config.adminEmails
        : [...DEFAULT_ADMIN_EMAILS]
    );
    const effectiveAdmins =
      normalizedAdmins.length > 0 ? normalizedAdmins : [...DEFAULT_ADMIN_EMAILS];
    this.adminEmails = new Set(effectiveAdmins);
    this.primaryAdminEmail = effectiveAdmins[0]!;
    this.bootstrapPassword = config.adminPassword?.trim() || undefined;
    this.bootstrapPasswordHash = config.adminPasswordHash?.trim() || undefined;

    const ttlRaw = config.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
    this.sessionTtlSeconds = Math.max(
      MIN_SESSION_TTL_SECONDS,
      Math.min(MAX_SESSION_TTL_SECONDS, Math.floor(ttlRaw))
    );
    this.cookieSecure = config.cookieSecure ?? 'auto';

    const explicitIkm = config.sessionSecret?.trim();
    this.hasExplicitSecretSource = Boolean(explicitIkm);
    const ikm = explicitIkm ? Buffer.from(explicitIkm, 'utf8') : randomBytes(32);
    const keys = this.deriveKeys(ikm);
    this.sessionKey = keys.sessionKey;
    this.challengeKey = keys.challengeKey;
  }

  private deriveKeys(ikm: Buffer): { sessionKey: Buffer; challengeKey: Buffer } {
    const salt = Buffer.from('n1-bridge-local-auth:v1', 'utf8');
    return {
      sessionKey: Buffer.from(hkdfSync('sha256', ikm, salt, 'numberone-bridge:local-session:v1', 32)),
      challengeKey: Buffer.from(hkdfSync('sha256', ikm, salt, 'numberone-bridge:device-challenge:v1', 32))
    };
  }

  /**
   * Persists a cryptographically random 256-bit signing key at `<dataDir>/.local-session.key`
   * (mode 0600, 100% async) so local login sessions survive server restarts.
   */
  public async ensureSessionKey(dataDir: string): Promise<void> {
    if (this.hasExplicitSecretSource || !dataDir) return;
    await fsp.mkdir(dataDir, { recursive: true });
    const keyPath = path.join(dataDir, '.local-session.key');
    let rawHex: string | null = null;
    try {
      const existing = (await fsp.readFile(keyPath, 'utf8')).trim();
      if (/^[0-9a-f]{64,}$/i.test(existing)) {
        rawHex = existing;
      }
    } catch {
      // Key file not created yet
    }
    if (!rawHex) {
      rawHex = randomBytes(32).toString('hex');
      const tmpPath = `${keyPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      await fsp.writeFile(tmpPath, `${rawHex}\n`, { mode: 0o600 });
      await fsp.rename(tmpPath, keyPath);
      await fsp.chmod(keyPath, 0o600).catch(() => undefined);
    }
    const keys = this.deriveKeys(Buffer.from(rawHex, 'hex'));
    this.sessionKey = keys.sessionKey;
    this.challengeKey = keys.challengeKey;
  }

  private shouldUseSecureCookie(isHttps: boolean): boolean {
    if (this.cookieSecure === 'true') return true;
    if (this.cookieSecure === 'false') return false;
    return isHttps;
  }

  private cookiePath(basePath: string): string {
    return basePath ? basePath : '/';
  }

  private sealEnvelope(payload: object, key: Buffer): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from('n1b-local-v2', 'ascii'));
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(payload), 'utf8'),
      cipher.final()
    ]);
    const tag = cipher.getAuthTag();
    return `v2.${iv.toString('base64url')}.${encrypted.toString('base64url')}.${tag.toString('base64url')}`;
  }

  private openEnvelope<T extends { exp?: number }>(packed: string, key: Buffer): T | null {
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
      decipher.setAAD(Buffer.from('n1b-local-v2', 'ascii'));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(plaintext) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const typed = parsed as T;
      const nowSec = Math.floor(Date.now() / 1000);
      if (typeof typed.exp !== 'number' || !Number.isFinite(typed.exp) || typed.exp <= nowSec) {
        return null;
      }
      return typed;
    } catch {
      return null;
    }
  }

  public needsInitialSetup(projection: BridgeProjection): boolean {
    return !projection.hasAnyLocalPassword();
  }

  public isAdminPrincipal(principal: VerifiedLocalIdentity): boolean {
    if (principal.principalId === 'system:admin') return true;
    if (principal.isAdmin === true) return true;
    if (principal.email && this.adminEmails.has(normalizeEmail(principal.email))) return true;
    return false;
  }

  public isAdminEmail(email: string): boolean {
    return this.adminEmails.has(normalizeEmail(email));
  }

  // ---- Sliding-window brute-force rate limiting ----

  public checkRateLimit(rateKey: string): void {
    const now = Date.now();
    const bucket = this.failureBuckets.get(rateKey);
    if (!bucket || bucket.length === 0) return;
    const recent = bucket.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    if (recent.length === 0) {
      this.failureBuckets.delete(rateKey);
      return;
    }
    if (recent.length !== bucket.length) {
      this.failureBuckets.set(rateKey, recent);
    }
    if (recent.length >= RATE_LIMIT_MAX_FAILURES) {
      throw new BridgeError(
        429,
        'RATE_LIMITED',
        'Too many failed sign-in attempts. Please wait a minute and try again.'
      );
    }
  }

  public recordFailure(rateKey: string): void {
    const now = Date.now();
    const existing = this.failureBuckets.get(rateKey) ?? [];
    const recent = existing.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    recent.push(now);
    this.failureBuckets.set(rateKey, recent);
    if (this.failureBuckets.size > 4096) {
      for (const [k, list] of this.failureBuckets.entries()) {
        if (list.every((ts) => now - ts >= RATE_LIMIT_WINDOW_MS)) {
          this.failureBuckets.delete(k);
        }
      }
    }
  }

  public clearFailures(rateKey: string): void {
    this.failureBuckets.delete(rateKey);
  }

  // ---- Local Email + Password verification ----

  public async verifyEmailPassword(
    email: string,
    password: string,
    projection: BridgeProjection
  ): Promise<PrincipalRecord | null> {
    const normalized = normalizeEmail(email);
    if (!normalized || !password) return null;
    const principal = projection.findActivePrincipalByEmail(normalized);
    if (!principal || principal.status === 'deleted' || !principal.passwordHash) {
      return null;
    }
    const ok = await verifyPassword(password, principal.passwordHash);
    return ok ? principal : null;
  }

  /**
   * Verifies email + password against scrypt hash and returns a sanitized identity summary
   * containing zero credential hashes.
   */
  public async lookupVerifiedEmailAccount(
    email: string,
    input: string,
    projection: BridgeProjection
  ): Promise<VerifiedLocalIdentity | null> {
    const normalized = normalizeEmail(email);
    if (!normalized || !input) return null;
    const principal = projection.findActivePrincipalByEmail(normalized);
    if (!principal || principal.status === 'deleted' || !principal.passwordHash) {
      return null;
    }
    const ok = await verifyPassword(input, principal.passwordHash);
    return ok ? toVerifiedIdentity(principal) : null;
  }

  // ---- Device Security Key challenge-response & portable key verification ----

  public createDeviceChallenge(options: {
    keyId: string;
    basePath: string;
    isHttps: boolean;
  }): { challenge: string; setCookieHeader: string } {
    const nowSec = Math.floor(Date.now() / 1000);
    const cid = randomBytes(16).toString('base64url');
    const challenge = randomBytes(32).toString('base64url');
    const payload: DeviceChallengePayload = {
      v: 1,
      cid,
      keyId: options.keyId,
      challenge,
      exp: nowSec + DEVICE_CHALLENGE_TTL_SECONDS
    };
    const sealed = this.sealEnvelope(payload, this.challengeKey);
    const setCookieHeader = serializeCookie({
      name: DEVICE_CHALLENGE_COOKIE,
      value: sealed,
      path: this.cookiePath(options.basePath),
      maxAgeSeconds: DEVICE_CHALLENGE_TTL_SECONDS,
      secure: this.shouldUseSecureCookie(options.isHttps),
      sameSite: 'Lax',
      httpOnly: true
    });
    return { challenge, setCookieHeader };
  }

  public clearChallengeCookieHeader(basePath: string, isHttps: boolean): string {
    return serializeCookie({
      name: DEVICE_CHALLENGE_COOKIE,
      value: '',
      path: this.cookiePath(basePath),
      maxAgeSeconds: 0,
      secure: this.shouldUseSecureCookie(isHttps),
      sameSite: 'Lax',
      httpOnly: true
    });
  }

  private markChallengeUsed(cid: string, expSec: number): boolean {
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.usedChallengeIds.has(cid)) return false;
    if (this.usedChallengeIds.size >= MAX_USED_CHALLENGES) {
      for (const [id, exp] of this.usedChallengeIds.entries()) {
        if (exp <= nowSec) this.usedChallengeIds.delete(id);
      }
      if (this.usedChallengeIds.size >= MAX_USED_CHALLENGES) {
        const oldest = this.usedChallengeIds.keys().next().value;
        if (oldest) this.usedChallengeIds.delete(oldest);
      }
    }
    this.usedChallengeIds.set(cid, expSec);
    return true;
  }

  /**
   * Verifies a WebCrypto ECDSA P-256 device key challenge signature (IEEE P1363 64-byte raw `r||s`).
   * Challenges are strictly single-use and bound to both `keyId` and the AEAD `n1b_dkey_chal` cookie.
   */
  public verifyDeviceChallengeSignature(options: {
    req: IncomingMessage;
    keyId: string;
    challenge: string;
    signature: string;
    projection: BridgeProjection;
  }): {
    identity: VerifiedLocalIdentity;
    principal: PrincipalRecord;
    deviceKey: DeviceKeyRecord;
    keyId: string;
    deviceName: string;
  } {
    const cookies = parseCookieMap(options.req.headers.cookie);
    const rawCookie = cookies.get(DEVICE_CHALLENGE_COOKIE);
    if (!rawCookie) {
      throw new BridgeError(401, 'CHALLENGE_EXPIRED', 'Device challenge missing or expired. Try again.');
    }

    const tx = this.openEnvelope<DeviceChallengePayload>(rawCookie, this.challengeKey);
    if (!tx || tx.v !== 1 || !tx.cid || !tx.keyId || !tx.challenge) {
      throw new BridgeError(401, 'CHALLENGE_EXPIRED', 'Device challenge invalid or expired. Try again.');
    }

    // Consume challenge immediately on verification attempt (prevents replay even on brute-force probes)
    if (!this.markChallengeUsed(tx.cid, tx.exp)) {
      throw new BridgeError(401, 'CHALLENGE_REPLAYED', 'Device challenge was already used.');
    }

    if (
      !timingSafeStringEquals(tx.keyId, options.keyId) ||
      !timingSafeStringEquals(tx.challenge, options.challenge)
    ) {
      throw new BridgeError(401, 'CHALLENGE_MISMATCH', 'Device challenge mismatch.');
    }

    const deviceKey = options.projection.deviceKeys[options.keyId];
    if (!deviceKey || !deviceKey.active || deviceKey.keyType !== 'ecdsa_p256' || !deviceKey.publicKeySpki) {
      throw new BridgeError(401, 'DEVICE_KEY_INVALID', 'Device security key is unknown or has been revoked.');
    }

    const principal = options.projection.principals[deviceKey.principalId];
    if (!principal || principal.status === 'deleted') {
      throw new BridgeError(401, 'PRINCIPAL_DISABLED', 'Account for this device key is no longer active.');
    }

    let sigBuf: Buffer;
    try {
      const normalizedSig = options.signature.trim().replace(/-/g, '+').replace(/_/g, '/');
      sigBuf = Buffer.from(normalizedSig, 'base64');
      if (sigBuf.length === 0) throw new Error('Empty signature');
    } catch {
      throw new BridgeError(401, 'INVALID_SIGNATURE', 'Malformed device key signature.');
    }

    let verified = false;
    try {
      const pubKey = createPublicKey({
        key: Buffer.from(deviceKey.publicKeySpki, 'base64'),
        format: 'der',
        type: 'spki'
      });
      const data = Buffer.from(tx.challenge, 'utf8');
      // WebCrypto SubtleCrypto ECDSA P-256 produces 64-byte IEEE P1363 (r || s) signatures;
      // also tolerate DER-encoded signatures from CLI/hardware clients if length !== 64.
      if (sigBuf.length === 64) {
        verified = cryptoVerify('sha256', data, { key: pubKey, dsaEncoding: 'ieee-p1363' }, sigBuf);
      } else {
        verified = cryptoVerify('sha256', data, pubKey, sigBuf);
      }
    } catch {
      verified = false;
    }

    if (!verified) {
      throw new BridgeError(401, 'INVALID_SIGNATURE', 'Device security key signature verification failed.');
    }

    return {
      identity: toVerifiedIdentity(principal),
      principal,
      deviceKey,
      keyId: deviceKey.keyId,
      deviceName: deviceKey.deviceName
    };
  }

  /**
   * Verifies a portable/fallback `n1b_dkey_...` device secret key against SHA-256 hashed projection state.
   */
  public verifyDeviceSecretKey(
    rawDeviceKey: string,
    projection: BridgeProjection
  ): { principal: PrincipalRecord; deviceKey: DeviceKeyRecord } | null {
    const trimmed = rawDeviceKey.trim();
    if (!trimmed) return null;
    const deviceKey = projection.findActiveDeviceKeyByHash(trimmed);
    if (!deviceKey || !deviceKey.active || deviceKey.keyType !== 'secret_key') {
      return null;
    }
    const principal = projection.principals[deviceKey.principalId];
    if (!principal || principal.status === 'deleted') {
      return null;
    }
    return { principal, deviceKey };
  }

  /**
   * Verifies a portable `n1b_dkey_...` device key and returns sanitized identity metadata
   * containing zero credential or key hashes.
   */
  public lookupVerifiedDeviceRecord(
    rawInput: string,
    projection: BridgeProjection
  ): { identity: VerifiedLocalIdentity; keyId: string; deviceName: string } | null {
    const trimmed = rawInput.trim();
    if (!trimmed) return null;
    const rec = projection.findActiveDeviceKeyByHash(trimmed);
    if (!rec || !rec.active || rec.keyType !== 'secret_key') {
      return null;
    }
    const principal = projection.principals[rec.principalId];
    if (!principal || principal.status === 'deleted') {
      return null;
    }
    return {
      identity: toVerifiedIdentity(principal),
      keyId: rec.keyId,
      deviceName: rec.deviceName
    };
  }

  // ---- Encrypted AEAD HttpOnly Local Session Cookies ----

  public createSessionCookie(options: {
    principal: VerifiedLocalIdentity;
    authMethod: 'local_password' | 'device_key';
    deviceKeyId?: string;
    basePath: string;
    isHttps: boolean;
  }): { actor: AuthenticatedPrincipal; setCookieHeader: string } {
    const nowSec = Math.floor(Date.now() / 1000);
    const sid = randomBytes(16).toString('base64url');
    const isAdmin = this.isAdminPrincipal(options.principal);
    const payload: LocalSessionPayload = {
      v: 1,
      sid,
      principalId: options.principal.principalId,
      ...(options.principal.email ? { email: options.principal.email } : {}),
      displayName: options.principal.displayName || options.principal.principalId,
      authMethod: options.authMethod,
      ...(options.deviceKeyId ? { deviceKeyId: options.deviceKeyId } : {}),
      iat: nowSec,
      exp: nowSec + this.sessionTtlSeconds
    };

    const sealed = this.sealEnvelope(payload, this.sessionKey);
    const setCookieHeader = serializeCookie({
      name: LOCAL_BROWSER_COOKIE,
      value: sealed,
      path: this.cookiePath(options.basePath),
      maxAgeSeconds: this.sessionTtlSeconds,
      secure: this.shouldUseSecureCookie(options.isHttps),
      sameSite: 'Lax',
      httpOnly: true
    });

    const actor: AuthenticatedPrincipal = {
      principalId: payload.principalId,
      displayName: payload.displayName,
      ...(payload.email ? { email: payload.email } : {}),
      isSystemAdmin: isAdmin,
      authMethod: options.authMethod
    };

    return { actor, setCookieHeader };
  }

  public hasSessionCookie(req: IncomingMessage): boolean {
    const cookies = parseCookieMap(req.headers.cookie);
    return Boolean(cookies.get(LOCAL_BROWSER_COOKIE));
  }

  public verifySessionFromRequest(
    req: IncomingMessage,
    projection: BridgeProjection
  ): AuthenticatedPrincipal | null {
    const cookies = parseCookieMap(req.headers.cookie);
    const raw = cookies.get(LOCAL_BROWSER_COOKIE);
    if (!raw) return null;

    const payload = this.openEnvelope<LocalSessionPayload>(raw, this.sessionKey);
    if (!payload || payload.v !== 1 || !payload.sid || !payload.principalId) {
      return null;
    }

    if (this.revokedSessionIds.has(payload.sid)) {
      return null;
    }

    const record = projection.principals[payload.principalId];
    if (!record || record.status === 'deleted') {
      return null;
    }

    // If the session was established via a Device Security Key, immediately invalidate if that key was revoked
    if (payload.authMethod === 'device_key' && payload.deviceKeyId) {
      const dk = projection.deviceKeys[payload.deviceKeyId];
      if (!dk || !dk.active) {
        return null;
      }
    }

    const isAdmin = this.isAdminPrincipal(record);
    return {
      principalId: record.principalId,
      displayName: record.displayName || payload.displayName,
      ...(record.email ? { email: record.email } : {}),
      isSystemAdmin: isAdmin,
      authMethod: payload.authMethod === 'device_key' ? 'device_key' : 'local_password'
    };
  }

  public revokeSessionFromRequest(req: IncomingMessage): void {
    const cookies = parseCookieMap(req.headers.cookie);
    const raw = cookies.get(LOCAL_BROWSER_COOKIE);
    if (!raw) return;

    const payload = this.openEnvelope<LocalSessionPayload>(raw, this.sessionKey);
    if (!payload?.sid) return;

    const nowSec = Math.floor(Date.now() / 1000);
    if (this.revokedSessionIds.size >= MAX_REVOKED_SESSIONS) {
      for (const [sid, exp] of this.revokedSessionIds.entries()) {
        if (exp <= nowSec) this.revokedSessionIds.delete(sid);
      }
      if (this.revokedSessionIds.size >= MAX_REVOKED_SESSIONS) {
        const oldest = this.revokedSessionIds.keys().next().value;
        if (oldest) this.revokedSessionIds.delete(oldest);
      }
    }
    this.revokedSessionIds.set(payload.sid, payload.exp);
  }

  public clearSessionCookieHeader(basePath: string, isHttps: boolean): string {
    return serializeCookie({
      name: LOCAL_BROWSER_COOKIE,
      value: '',
      path: this.cookiePath(basePath),
      maxAgeSeconds: 0,
      secure: this.shouldUseSecureCookie(isHttps),
      sameSite: 'Lax',
      httpOnly: true
    });
  }
}
