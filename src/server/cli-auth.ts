import { randomBytes } from 'node:crypto';
import { sha256Hex, timingSafeUtf8Equals } from '../core/hash.js';
import { AuthenticatedPrincipal } from '../core/types.js';
import { BridgeError } from '../domain/commands.js';

export const CLI_AUTH_TTL_SECONDS = 600; // 10 minutes
export const CLI_AUTH_POLL_INTERVAL_MS = 1500;
const CLI_AUTH_MAX_PENDING = 256;
const RATE_WINDOW_MS = 60_000;
const MAX_STARTS_PER_MINUTE = 20;
const MAX_POLLS_PER_MINUTE = 120;
const MAX_FAILURES_PER_MINUTE = 20;

const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export type CliAuthRequestStatus = 'pending' | 'approved' | 'denied' | 'consumed' | 'expired';

export interface CliAuthStartInput {
  client?: string;
  deviceName?: string;
  hostname?: string;
  label?: string;
  origin: string;
  basePath: string;
  rateKey: string;
}

export interface CliAuthStartResult {
  requestId: string;
  pollSecret: string;
  userCode: string;
  verificationUrl: string;
  label: string;
  expiresAt: string;
  expiresInSeconds: number;
  pollIntervalMs: number;
}

export interface CliAuthPendingSummary {
  userCode: string;
  client: string;
  deviceName: string;
  hostname: string;
  label: string;
  status: CliAuthRequestStatus;
  createdAt: string;
  expiresAt: string;
}

export interface CliAuthApprovedActor {
  principalId: string;
  displayName: string;
  email?: string;
  isSystemAdmin: boolean;
  authMethod: AuthenticatedPrincipal['authMethod'];
}

export interface CliAuthApprovalPayload {
  rawToken: string;
  tokenId: string;
  prefix: string;
  label: string;
  actor: CliAuthApprovedActor;
}

export type CliAuthPollResult =
  | {
      status: 'pending';
      userCode: string;
      expiresAt: string;
      pollIntervalMs: number;
    }
  | {
      status: 'approved';
      userCode: string;
      token: string;
      tokenId: string;
      prefix: string;
      label: string;
      actor: CliAuthApprovedActor;
    }
  | {
      status: 'denied' | 'expired' | 'consumed';
      userCode: string;
    };

interface CliAuthEntry {
  requestId: string;
  pollSecretHash: string;
  userCode: string;
  client: string;
  deviceName: string;
  hostname: string;
  label: string;
  status: CliAuthRequestStatus;
  createdAtMs: number;
  expiresAtMs: number;
  rawToken?: string;
  tokenId?: string;
  prefix?: string;
  approvedLabel?: string;
  approvedActor?: CliAuthApprovedActor;
}

function sanitizeLabelSegment(raw: unknown, fallback: string, maxLen: number): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .trim()
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, maxLen)
    .trim();
  return cleaned || fallback;
}

export function normalizeCliUserCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const compact = raw.trim().toUpperCase().replace(/[\s-]+/g, '');
  if (compact.length !== 8) return null;
  for (let i = 0; i < compact.length; i += 1) {
    if (!USER_CODE_ALPHABET.includes(compact[i]!)) {
      return null;
    }
  }
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

function generateUserCode(): string {
  const bytes = randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    raw += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length]!;
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/**
 * In-memory, rate-limited, single-use CLI Device-Code Authorization Manager.
 *
 * Allows `n1 bridge login` / `n1-bridge login` to authenticate seamlessly against the user's
 * browser session (Google OAuth, 1-Click Device Security Key, or Local Email + Password)
 * and receive an event-sourced revocable API token once — never writing raw tokens to disk
 * on the Bridge server.
 */
export class CliAuthManager {
  private readonly ttlMs: number;
  private readonly pollIntervalMs: number;
  private readonly byRequestId = new Map<string, CliAuthEntry>();
  private readonly byUserCode = new Map<string, string>(); // userCode -> requestId
  private readonly rateBuckets = new Map<string, number[]>();

  constructor(options?: { ttlSeconds?: number; pollIntervalMs?: number }) {
    const ttlSec = options?.ttlSeconds ?? CLI_AUTH_TTL_SECONDS;
    this.ttlMs = Math.max(5, Math.min(1800, Math.floor(ttlSec))) * 1000;
    const pollMs = options?.pollIntervalMs ?? CLI_AUTH_POLL_INTERVAL_MS;
    this.pollIntervalMs = Math.max(100, Math.min(10_000, Math.floor(pollMs)));
  }

  private consumeRateLimit(key: string, maxPerMinute: number, message: string): void {
    const now = Date.now();
    const existing = this.rateBuckets.get(key) ?? [];
    const recent = existing.filter((ts) => now - ts < RATE_WINDOW_MS);
    if (recent.length >= maxPerMinute) {
      this.rateBuckets.set(key, recent);
      throw new BridgeError(429, 'RATE_LIMITED', message);
    }
    recent.push(now);
    this.rateBuckets.set(key, recent);
    if (this.rateBuckets.size > 4096) {
      for (const [k, list] of this.rateBuckets.entries()) {
        if (list.every((ts) => now - ts >= RATE_WINDOW_MS)) {
          this.rateBuckets.delete(k);
        }
      }
    }
  }

  private pruneExpired(now = Date.now()): void {
    for (const [reqId, entry] of this.byRequestId.entries()) {
      if (now >= entry.expiresAtMs && entry.status === 'pending') {
        entry.status = 'expired';
        delete entry.rawToken;
      }
      // Retain terminal states briefly (5 min past expiry) for clean poll diagnostics, then evict
      if (now >= entry.expiresAtMs + 300_000) {
        this.byRequestId.delete(reqId);
        this.byUserCode.delete(entry.userCode);
      }
    }
  }

  public startRequest(input: CliAuthStartInput): CliAuthStartResult {
    this.consumeRateLimit(
      `cli:start:${input.rateKey}`,
      MAX_STARTS_PER_MINUTE,
      'Too many CLI login attempts. Please wait a minute and try again.'
    );
    const now = Date.now();
    this.pruneExpired(now);

    while (this.byRequestId.size >= CLI_AUTH_MAX_PENDING) {
      const oldestKey = this.byRequestId.keys().next().value;
      if (!oldestKey) break;
      const old = this.byRequestId.get(oldestKey);
      this.byRequestId.delete(oldestKey);
      if (old) this.byUserCode.delete(old.userCode);
    }

    let userCode = generateUserCode();
    for (let attempt = 0; attempt < 8 && this.byUserCode.has(userCode); attempt += 1) {
      userCode = generateUserCode();
    }

    const requestId = `cliauth_${randomBytes(18).toString('base64url')}`;
    const pollSecret = randomBytes(24).toString('base64url');
    const pollSecretHash = sha256Hex(pollSecret);

    const client = sanitizeLabelSegment(input.client, 'numberone-cli', 64);
    const hostname = sanitizeLabelSegment(input.hostname, 'workstation', 64);
    const deviceName = sanitizeLabelSegment(input.deviceName, `${client} (${hostname})`, 96);
    const defaultLabel = `${client}:${hostname}`.slice(0, 80);
    const label = sanitizeLabelSegment(input.label, defaultLabel, 80);

    const entry: CliAuthEntry = {
      requestId,
      pollSecretHash,
      userCode,
      client,
      deviceName,
      hostname,
      label,
      status: 'pending',
      createdAtMs: now,
      expiresAtMs: now + this.ttlMs
    };

    this.byRequestId.set(requestId, entry);
    this.byUserCode.set(userCode, requestId);

    const cleanBase = input.basePath ? input.basePath : '';
    const verificationUrl = `${input.origin}${cleanBase}/?cliAuth=${encodeURIComponent(userCode)}`;

    return {
      requestId,
      pollSecret,
      userCode,
      verificationUrl,
      label,
      expiresAt: new Date(entry.expiresAtMs).toISOString(),
      expiresInSeconds: Math.round(this.ttlMs / 1000),
      pollIntervalMs: this.pollIntervalMs
    };
  }

  public getPendingSummary(rawUserCode: string): CliAuthPendingSummary {
    const now = Date.now();
    this.pruneExpired(now);
    const code = normalizeCliUserCode(rawUserCode);
    if (!code) {
      throw new BridgeError(400, 'INVALID_USER_CODE', 'CLI login code must be 8 characters (XXXX-XXXX).');
    }
    const reqId = this.byUserCode.get(code);
    const entry = reqId ? this.byRequestId.get(reqId) : undefined;
    if (!entry) {
      throw new BridgeError(404, 'CLI_AUTH_NOT_FOUND', 'CLI login request was not found or has expired.');
    }
    if (now >= entry.expiresAtMs && entry.status === 'pending') {
      entry.status = 'expired';
    }
    return {
      userCode: entry.userCode,
      client: entry.client,
      deviceName: entry.deviceName,
      hostname: entry.hostname,
      label: entry.label,
      status: entry.status,
      createdAt: new Date(entry.createdAtMs).toISOString(),
      expiresAt: new Date(entry.expiresAtMs).toISOString()
    };
  }

  public requirePendingForDecision(rawUserCode: string): CliAuthPendingSummary {
    const summary = this.getPendingSummary(rawUserCode);
    if (summary.status === 'expired') {
      throw new BridgeError(410, 'CLI_AUTH_EXPIRED', 'This CLI login request has expired. Run login again.');
    }
    if (summary.status !== 'pending') {
      throw new BridgeError(
        409,
        'CLI_AUTH_ALREADY_DECIDED',
        `CLI login request ${summary.userCode} is already ${summary.status}.`
      );
    }
    return summary;
  }

  public approveRequest(rawUserCode: string, approval: CliAuthApprovalPayload): CliAuthPendingSummary {
    const summary = this.requirePendingForDecision(rawUserCode);
    const reqId = this.byUserCode.get(summary.userCode)!;
    const entry = this.byRequestId.get(reqId)!;

    entry.status = 'approved';
    entry.rawToken = approval.rawToken;
    entry.tokenId = approval.tokenId;
    entry.prefix = approval.prefix;
    entry.approvedLabel = approval.label;
    entry.approvedActor = approval.actor;

    return {
      ...summary,
      label: approval.label,
      status: 'approved'
    };
  }

  public denyRequest(rawUserCode: string): CliAuthPendingSummary {
    const summary = this.requirePendingForDecision(rawUserCode);
    const reqId = this.byUserCode.get(summary.userCode)!;
    const entry = this.byRequestId.get(reqId)!;
    entry.status = 'denied';
    delete entry.rawToken;
    return {
      ...summary,
      status: 'denied'
    };
  }

  public pollRequest(options: {
    requestId: string;
    pollSecret: string;
    rateKey: string;
  }): CliAuthPollResult {
    this.consumeRateLimit(
      `cli:poll:${options.rateKey}`,
      MAX_POLLS_PER_MINUTE,
      'Polling too rapidly. Please respect pollIntervalMs.'
    );
    const now = Date.now();
    this.pruneExpired(now);

    const requestId = options.requestId.trim();
    const pollSecret = options.pollSecret.trim();
    if (!requestId || !pollSecret) {
      throw new BridgeError(400, 'INVALID_POLL_REQUEST', 'Both requestId and pollSecret are required.');
    }

    const entry = this.byRequestId.get(requestId);
    if (!entry) {
      this.consumeRateLimit(
        `cli:fail:${options.rateKey}`,
        MAX_FAILURES_PER_MINUTE,
        'Too many invalid CLI poll requests.'
      );
      throw new BridgeError(404, 'CLI_AUTH_NOT_FOUND', 'CLI login request not found or expired.');
    }

    const candidateHash = sha256Hex(pollSecret);
    if (!timingSafeUtf8Equals(candidateHash, entry.pollSecretHash)) {
      this.consumeRateLimit(
        `cli:fail:${options.rateKey}`,
        MAX_FAILURES_PER_MINUTE,
        'Too many invalid CLI poll requests.'
      );
      throw new BridgeError(401, 'INVALID_POLL_SECRET', 'CLI poll secret verification failed.');
    }

    if (now >= entry.expiresAtMs && entry.status === 'pending') {
      entry.status = 'expired';
      delete entry.rawToken;
    }

    if (entry.status === 'pending') {
      return {
        status: 'pending',
        userCode: entry.userCode,
        expiresAt: new Date(entry.expiresAtMs).toISOString(),
        pollIntervalMs: this.pollIntervalMs
      };
    }

    if (entry.status === 'approved' && entry.rawToken && entry.tokenId && entry.approvedActor) {
      // Single-use atomic handoff: wipe raw token from memory immediately on delivery
      const token = entry.rawToken;
      const tokenId = entry.tokenId;
      const prefix = entry.prefix ?? token.slice(0, 12);
      const label = entry.approvedLabel ?? entry.label;
      const actor = entry.approvedActor;
      delete entry.rawToken;
      entry.status = 'consumed';
      return {
        status: 'approved',
        userCode: entry.userCode,
        token,
        tokenId,
        prefix,
        label,
        actor
      };
    }

    return {
      status: entry.status === 'approved' ? 'consumed' : entry.status,
      userCode: entry.userCode
    };
  }
}
