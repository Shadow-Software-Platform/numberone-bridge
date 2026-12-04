import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { stripTrailingSlashes } from './config.js';

export const BRIDGE_CREDENTIALS_SCHEMA_VERSION = 1 as const;

const SAFE_SECRET_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~+/=-:';

function rebuildSafeSecret(raw: unknown, maxLen = 512): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  let clean = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const idx = SAFE_SECRET_ALPHABET.indexOf(trimmed[i]!);
    if (idx === -1) return null;
    clean += SAFE_SECRET_ALPHABET[idx]!;
  }
  return clean;
}

async function readRegularFileNoFollow(filePath: string, maxBytes: number): Promise<string | null> {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(filePath, openFlags);
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) {
      return null;
    }
    return await fh.readFile('utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') {
      return null;
    }
    throw err;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

export const SavedBridgeCredentialEntrySchema = z.object({
  bridgeUrl: z.string().min(1).max(2048),
  token: z.string().min(1).max(1024),
  tokenId: z.string().min(1).max(128).optional(),
  prefix: z.string().min(1).max(64).optional(),
  label: z.string().min(1).max(120).optional(),
  principalId: z.string().min(1).max(160).optional(),
  displayName: z.string().min(1).max(160).optional(),
  email: z.string().min(1).max(254).optional(),
  isSystemAdmin: z.boolean().optional(),
  authMethod: z.string().min(1).max(64).optional(),
  allowPrivateHosts: z.boolean().optional(),
  savedAt: z.string().min(1),
  updatedAt: z.string().min(1)
});

export type SavedBridgeCredentialEntry = z.infer<typeof SavedBridgeCredentialEntrySchema>;

export const BridgeCredentialsStoreSchema = z.object({
  schemaVersion: z.literal(BRIDGE_CREDENTIALS_SCHEMA_VERSION),
  updatedAt: z.string().min(1),
  defaultBridgeUrl: z.string().min(1).max(2048).optional(),
  bridges: z.record(z.string(), SavedBridgeCredentialEntrySchema).default({})
});

export type BridgeCredentialsStore = z.infer<typeof BridgeCredentialsStoreSchema>;

export interface SanitizedBridgeCredentialSummary {
  bridgeUrl: string;
  tokenId?: string;
  prefix?: string;
  label?: string;
  principalId?: string;
  displayName?: string;
  email?: string;
  isSystemAdmin?: boolean;
  authMethod?: string;
  allowPrivateHosts?: boolean;
  savedAt: string;
  updatedAt: string;
  isDefault: boolean;
}

export interface CredentialStorePathOptions {
  profileDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Normalizes a Bridge HTTP/HTTPS URL into a canonical credential lookup key
 * (`origin + pathname` with no trailing slash and no embedded credentials).
 */
export function normalizeBridgeCredentialUrl(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const cleanPath = stripTrailingSlashes(parsed.pathname);
    return `${parsed.origin}${cleanPath === '/' ? '' : cleanPath}`;
  } catch {
    return null;
  }
}

export function resolveNumberOneProfileDir(options: CredentialStorePathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = options.profileDir?.trim() || env.N1_PROFILE_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  const home = options.homeDir ?? os.homedir();
  return path.join(home, '.numberone');
}

export function resolveCredentialsFilePath(options: CredentialStorePathOptions = {}): string {
  return path.join(resolveNumberOneProfileDir(options), 'credentials.json');
}

async function assertNotSymlinkIfExists(targetPath: string): Promise<void> {
  try {
    const st = await fsp.lstat(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to read or write credentials through symlink: ${targetPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return;
    }
    throw err;
  }
}

export async function readBridgeCredentials(
  options: CredentialStorePathOptions = {}
): Promise<BridgeCredentialsStore | null> {
  const filePath = resolveCredentialsFilePath(options);
  try {
    const raw = await readRegularFileNoFollow(filePath, 1_000_000);
    if (raw === null) return null;
    const parsed = BridgeCredentialsStoreSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const normalizedBridges: Record<string, SavedBridgeCredentialEntry> = {};
    for (const [k, entry] of Object.entries(parsed.data.bridges)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const key = normalizeBridgeCredentialUrl(entry.bridgeUrl) ?? normalizeBridgeCredentialUrl(k);
      if (!key || FORBIDDEN_KEYS.has(key)) continue;
      const cleanToken = rebuildSafeSecret(entry.token, 1024);
      if (!cleanToken) continue;
      const cleanTokenId = entry.tokenId
        ? (rebuildSafeSecret(entry.tokenId, 128) ?? undefined)
        : undefined;
      normalizedBridges[key] = {
        ...entry,
        bridgeUrl: key,
        token: cleanToken,
        ...(cleanTokenId ? { tokenId: cleanTokenId } : {})
      };
    }
    const defaultUrl = normalizeBridgeCredentialUrl(parsed.data.defaultBridgeUrl) ?? undefined;
    return {
      schemaVersion: BRIDGE_CREDENTIALS_SCHEMA_VERSION,
      updatedAt: parsed.data.updatedAt,
      ...(defaultUrl && Object.prototype.hasOwnProperty.call(normalizedBridges, defaultUrl)
        ? { defaultBridgeUrl: defaultUrl }
        : {}),
      bridges: normalizedBridges
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    return null;
  }
}

export async function writeBridgeCredentials(
  store: BridgeCredentialsStore,
  options: CredentialStorePathOptions = {}
): Promise<string> {
  const dir = resolveNumberOneProfileDir(options);
  const filePath = path.join(dir, 'credentials.json');
  await assertNotSymlinkIfExists(dir);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700).catch(() => undefined);
  await assertNotSymlinkIfExists(filePath);

  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const serialized = JSON.stringify(store, null, 2) + '\n';
  const handle = await fsp.open(tmpPath, 'wx', 0o600);
  try {
    await handle.writeFile(serialized, 'utf8');
    await handle.sync().catch(() => undefined);
  } finally {
    await handle.close();
  }
  await fsp.rename(tmpPath, filePath);
  await fsp.chmod(filePath, 0o600).catch(() => undefined);
  return filePath;
}

export async function saveBridgeCredential(
  input: {
    bridgeUrl: string;
    token: string;
    tokenId?: string;
    prefix?: string;
    label?: string;
    principalId?: string;
    displayName?: string;
    email?: string;
    isSystemAdmin?: boolean;
    authMethod?: string;
    allowPrivateHosts?: boolean;
    setDefault?: boolean;
  },
  options: CredentialStorePathOptions = {}
): Promise<{ filePath: string; entry: SavedBridgeCredentialEntry; isDefault: boolean }> {
  const key = normalizeBridgeCredentialUrl(input.bridgeUrl);
  if (!key || FORBIDDEN_KEYS.has(key)) {
    throw new Error(`Invalid Bridge URL for credential storage: "${input.bridgeUrl}"`);
  }
  const token = input.token.trim();
  if (!token) {
    throw new Error('Cannot save an empty Bridge token.');
  }

  const nowIso = new Date().toISOString();
  const existing = (await readBridgeCredentials(options)) ?? {
    schemaVersion: BRIDGE_CREDENTIALS_SCHEMA_VERSION,
    updatedAt: nowIso,
    bridges: {}
  };

  const prev = existing.bridges[key];
  const entry: SavedBridgeCredentialEntry = {
    bridgeUrl: key,
    token,
    ...(input.tokenId ? { tokenId: input.tokenId } : {}),
    ...(input.prefix ? { prefix: input.prefix } : { prefix: token.slice(0, 12) }),
    ...(input.label ? { label: input.label } : {}),
    ...(input.principalId ? { principalId: input.principalId } : {}),
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.email ? { email: input.email } : {}),
    ...(input.isSystemAdmin !== undefined ? { isSystemAdmin: input.isSystemAdmin } : {}),
    ...(input.authMethod ? { authMethod: input.authMethod } : {}),
    ...(input.allowPrivateHosts !== undefined
      ? { allowPrivateHosts: input.allowPrivateHosts }
      : prev?.allowPrivateHosts !== undefined
        ? { allowPrivateHosts: prev.allowPrivateHosts }
        : {}),
    savedAt: prev?.savedAt ?? nowIso,
    updatedAt: nowIso
  };

  const nextBridges: Record<string, SavedBridgeCredentialEntry> = {
    ...existing.bridges,
    [key]: entry
  };
  const shouldBeDefault = input.setDefault === true || !existing.defaultBridgeUrl;
  const nextDefault = shouldBeDefault ? key : existing.defaultBridgeUrl;

  const nextStore: BridgeCredentialsStore = {
    schemaVersion: BRIDGE_CREDENTIALS_SCHEMA_VERSION,
    updatedAt: nowIso,
    ...(nextDefault ? { defaultBridgeUrl: nextDefault } : {}),
    bridges: nextBridges
  };

  const filePath = await writeBridgeCredentials(nextStore, options);
  return { filePath, entry, isDefault: nextDefault === key };
}

export async function removeBridgeCredential(
  bridgeUrl?: string,
  options: CredentialStorePathOptions & { all?: boolean } = {}
): Promise<{
  removed: SavedBridgeCredentialEntry[];
  filePath: string;
}> {
  const filePath = resolveCredentialsFilePath(options);
  const existing = await readBridgeCredentials(options);
  if (!existing) {
    return { removed: [], filePath };
  }

  const nowIso = new Date().toISOString();
  if (options.all) {
    const removed = Object.values(existing.bridges);
    await writeBridgeCredentials(
      {
        schemaVersion: BRIDGE_CREDENTIALS_SCHEMA_VERSION,
        updatedAt: nowIso,
        bridges: {}
      },
      options
    );
    return { removed, filePath };
  }

  const targetKey =
    normalizeBridgeCredentialUrl(bridgeUrl) ?? existing.defaultBridgeUrl ?? null;
  if (!targetKey || !Object.prototype.hasOwnProperty.call(existing.bridges, targetKey)) {
    return { removed: [], filePath };
  }

  const removedEntry = existing.bridges[targetKey]!;
  const remaining: Record<string, SavedBridgeCredentialEntry> = {};
  for (const [k, v] of Object.entries(existing.bridges)) {
    if (k !== targetKey) remaining[k] = v;
  }
  const remainingKeys = Object.keys(remaining);
  const nextDefault =
    existing.defaultBridgeUrl === targetKey
      ? remainingKeys[0]
      : existing.defaultBridgeUrl;

  await writeBridgeCredentials(
    {
      schemaVersion: BRIDGE_CREDENTIALS_SCHEMA_VERSION,
      updatedAt: nowIso,
      ...(nextDefault ? { defaultBridgeUrl: nextDefault } : {}),
      bridges: remaining
    },
    options
  );
  return { removed: [removedEntry], filePath };
}

export async function listSavedBridgeCredentials(
  options: CredentialStorePathOptions = {}
): Promise<{
  filePath: string;
  defaultBridgeUrl: string | null;
  entries: SanitizedBridgeCredentialSummary[];
}> {
  const filePath = resolveCredentialsFilePath(options);
  const existing = await readBridgeCredentials(options);
  if (!existing) {
    return { filePath, defaultBridgeUrl: null, entries: [] };
  }
  const entries = Object.values(existing.bridges).map((entry) => ({
    bridgeUrl: entry.bridgeUrl,
    ...(entry.tokenId ? { tokenId: entry.tokenId } : {}),
    ...(entry.prefix ? { prefix: entry.prefix } : {}),
    ...(entry.label ? { label: entry.label } : {}),
    ...(entry.principalId ? { principalId: entry.principalId } : {}),
    ...(entry.displayName ? { displayName: entry.displayName } : {}),
    ...(entry.email ? { email: entry.email } : {}),
    ...(entry.isSystemAdmin !== undefined ? { isSystemAdmin: entry.isSystemAdmin } : {}),
    ...(entry.authMethod ? { authMethod: entry.authMethod } : {}),
    ...(entry.allowPrivateHosts !== undefined ? { allowPrivateHosts: entry.allowPrivateHosts } : {}),
    savedAt: entry.savedAt,
    updatedAt: entry.updatedAt,
    isDefault: existing.defaultBridgeUrl === entry.bridgeUrl
  }));
  return {
    filePath,
    defaultBridgeUrl: existing.defaultBridgeUrl ?? null,
    entries
  };
}

export async function resolveSavedBridgeCredential(
  input: {
    bridgeUrl?: string;
    token?: string;
    defaultBridgeUrlFallback?: string;
  } & CredentialStorePathOptions = {}
): Promise<{
  bridgeUrl: string;
  token?: string;
  source: 'explicit' | 'env' | 'credentials' | 'none';
  entry?: SavedBridgeCredentialEntry;
}> {
  const env = input.env ?? process.env;
  const store = await readBridgeCredentials(input);
  const envUrl = env.BRIDGE_URL?.trim() || env.N1_BRIDGE_URL?.trim() || undefined;
  const rawBridgeUrl =
    input.bridgeUrl?.trim() ||
    envUrl ||
    store?.defaultBridgeUrl ||
    input.defaultBridgeUrlFallback ||
    'http://127.0.0.1:8080';
  const normalizedUrl = normalizeBridgeCredentialUrl(rawBridgeUrl) ?? rawBridgeUrl;

  const explicitToken = input.token?.trim();
  if (explicitToken) {
    return { bridgeUrl: normalizedUrl, token: explicitToken, source: 'explicit' };
  }

  const envToken = env.BRIDGE_TOKEN?.trim() || env.N1_BRIDGE_TOKEN?.trim();
  if (envToken) {
    return { bridgeUrl: normalizedUrl, token: envToken, source: 'env' };
  }

  const saved = store?.bridges[normalizedUrl];
  if (saved?.token) {
    return {
      bridgeUrl: normalizedUrl,
      token: saved.token,
      source: 'credentials',
      entry: saved
    };
  }

  return { bridgeUrl: normalizedUrl, source: 'none' };
}

export interface PerformCliLoginOptions extends CredentialStorePathOptions {
  bridgeUrl: string;
  token?: string;
  deviceKey?: string;
  keyFilePath?: string;
  email?: string;
  password?: string;
  label?: string;
  client?: string;
  deviceName?: string;
  setDefault?: boolean;
  timeoutMs?: number;
  onVerificationPrompt?: (info: {
    userCode: string;
    verificationUrl: string;
    expiresAt: string;
  }) => void | Promise<void>;
}

export interface PerformCliLoginResult {
  bridgeUrl: string;
  filePath: string;
  tokenId?: string;
  prefix: string;
  label?: string;
  principalId: string;
  displayName: string;
  email?: string;
  isSystemAdmin: boolean;
  authMethod: string;
  isDefault: boolean;
}

async function parseJsonOrEmpty(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function extractBridgeError(status: number, body: Record<string, unknown>): string {
  const err = body.error;
  if (err && typeof err === 'object' && 'message' in err) {
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' ? `${rec.code}: ` : '';
    return `HTTP ${status} (${code}${String(rec.message ?? '')})`;
  }
  return `HTTP ${status}`;
}

async function readPortableDeviceKeyFromFile(keyFilePath: string): Promise<string> {
  const resolved = path.resolve(keyFilePath);
  const rawContent = await readRegularFileNoFollow(resolved, 64_000);
  if (rawContent === null) {
    throw new Error(`Invalid device key file: ${resolved}`);
  }
  const raw = rawContent.trim();
  let candidate = '';
  if (raw.startsWith('n1b_dkey_')) {
    candidate = raw;
  } else {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    candidate =
      typeof parsed.deviceKey === 'string'
        ? parsed.deviceKey
        : typeof parsed.key === 'string'
          ? parsed.key
          : '';
  }
  const clean = rebuildSafeSecret(candidate, 300);
  if (!clean || !/^n1b_dkey_[A-Za-z0-9_-]{8,256}$/.test(clean)) {
    throw new Error('Device key file does not contain a valid n1b_dkey_... key.');
  }
  return clean;
}

/**
 * Authenticates a CLI against a Number One Bridge instance via:
 *  1. Direct bearer token verification (`token`),
 *  2. Headless Portable Device Security Key / Local Email+Password exchange (`/api/v1/auth/cli/exchange`), or
 *  3. Interactive Browser / Device-Code approval (`/api/v1/auth/cli/start` + `/poll`),
 * and saves the resulting revocable credential in `~/.numberone/credentials.json` (`0o600`).
 */
export async function performCliBridgeLogin(
  options: PerformCliLoginOptions
): Promise<PerformCliLoginResult> {
  const baseUrl = normalizeBridgeCredentialUrl(options.bridgeUrl);
  if (!baseUrl) {
    throw new Error(`Invalid Bridge URL: "${options.bridgeUrl}"`);
  }

  const hostName = os.hostname() || 'workstation';
  const client = options.client?.trim() || 'n1-bridge-cli';
  const defaultLabel = options.label?.trim() || `${client}:${hostName}`;

  // 1. Direct token verification & save
  if (options.token?.trim()) {
    const rawToken = options.token.trim();
    const res = await fetch(`${baseUrl}/api/v1/me`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${rawToken}`
      },
      signal: AbortSignal.timeout(15_000)
    });
    const body = await parseJsonOrEmpty(res);
    if (!res.ok || !body.actor || typeof body.actor !== 'object') {
      throw new Error(`Bridge token verification failed: ${extractBridgeError(res.status, body)}`);
    }
    const actor = body.actor as {
      principalId: string;
      displayName: string;
      email?: string;
      isSystemAdmin?: boolean;
      authMethod?: string;
    };
    const saved = await saveBridgeCredential(
      {
        bridgeUrl: baseUrl,
        token: rawToken,
        label: defaultLabel,
        principalId: actor.principalId,
        displayName: actor.displayName,
        email: actor.email,
        isSystemAdmin: Boolean(actor.isSystemAdmin),
        authMethod: actor.authMethod ?? 'api_token',
        setDefault: options.setDefault
      },
      options
    );
    return {
      bridgeUrl: baseUrl,
      filePath: saved.filePath,
      prefix: saved.entry.prefix ?? rawToken.slice(0, 12),
      label: saved.entry.label,
      principalId: actor.principalId,
      displayName: actor.displayName,
      ...(actor.email ? { email: actor.email } : {}),
      isSystemAdmin: Boolean(actor.isSystemAdmin),
      authMethod: actor.authMethod ?? 'api_token',
      isDefault: saved.isDefault
    };
  }

  // 2. Headless Device Security Key or Local Email + Password exchange
  const resolvedDeviceKey = options.keyFilePath
    ? await readPortableDeviceKeyFromFile(options.keyFilePath)
    : options.deviceKey?.trim();
  if (resolvedDeviceKey || (options.email?.trim() && options.password)) {
    const payload = resolvedDeviceKey
      ? { deviceKey: resolvedDeviceKey, label: defaultLabel }
      : { email: options.email!.trim(), password: options.password!, label: defaultLabel };
    const res = await fetch(`${baseUrl}/api/v1/auth/cli/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000)
    });
    const body = await parseJsonOrEmpty(res);
    if (!res.ok || typeof body.token !== 'string' || !body.actor || typeof body.actor !== 'object') {
      throw new Error(`Bridge CLI exchange failed: ${extractBridgeError(res.status, body)}`);
    }
    const actor = body.actor as {
      principalId: string;
      displayName: string;
      email?: string;
      isSystemAdmin?: boolean;
      authMethod?: string;
    };
    const tokenId = typeof body.tokenId === 'string' ? body.tokenId : undefined;
    const prefix = typeof body.prefix === 'string' ? body.prefix : body.token.slice(0, 12);
    const label = typeof body.label === 'string' ? body.label : defaultLabel;
    const saved = await saveBridgeCredential(
      {
        bridgeUrl: baseUrl,
        token: body.token,
        tokenId,
        prefix,
        label,
        principalId: actor.principalId,
        displayName: actor.displayName,
        email: actor.email,
        isSystemAdmin: Boolean(actor.isSystemAdmin),
        authMethod: resolvedDeviceKey ? 'cli_device_key' : 'cli_local_password',
        setDefault: options.setDefault
      },
      options
    );
    return {
      bridgeUrl: baseUrl,
      filePath: saved.filePath,
      ...(tokenId ? { tokenId } : {}),
      prefix,
      label,
      principalId: actor.principalId,
      displayName: actor.displayName,
      ...(actor.email ? { email: actor.email } : {}),
      isSystemAdmin: Boolean(actor.isSystemAdmin),
      authMethod: saved.entry.authMethod ?? 'cli_exchange',
      isDefault: saved.isDefault
    };
  }

  // 3. Interactive Browser / Device-Code Login (Google OAuth, 1-Click Device Key, or Local Auth)
  const startRes = await fetch(`${baseUrl}/api/v1/auth/cli/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client,
      hostname: hostName,
      deviceName: options.deviceName?.trim() || `${client} on ${hostName}`,
      label: defaultLabel
    }),
    signal: AbortSignal.timeout(15_000)
  });
  const startBody = await parseJsonOrEmpty(startRes);
  if (
    !startRes.ok ||
    typeof startBody.requestId !== 'string' ||
    typeof startBody.pollSecret !== 'string' ||
    typeof startBody.userCode !== 'string' ||
    typeof startBody.verificationUrl !== 'string'
  ) {
    throw new Error(`Could not initiate CLI login: ${extractBridgeError(startRes.status, startBody)}`);
  }

  const requestId = startBody.requestId;
  const pollSecret = startBody.pollSecret;
  const userCode = startBody.userCode;
  const verificationUrl = startBody.verificationUrl;
  const expiresAt = typeof startBody.expiresAt === 'string' ? startBody.expiresAt : new Date(Date.now() + 600_000).toISOString();
  const pollIntervalMs =
    typeof startBody.pollIntervalMs === 'number' && startBody.pollIntervalMs >= 100
      ? startBody.pollIntervalMs
      : 1500;

  if (options.onVerificationPrompt) {
    await options.onVerificationPrompt({ userCode, verificationUrl, expiresAt });
  }

  const deadlineMs = Date.now() + Math.max(2000, options.timeoutMs ?? 600_000);
  while (Date.now() < deadlineMs) {
    const pollRes = await fetch(`${baseUrl}/api/v1/auth/cli/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ requestId, pollSecret }),
      signal: AbortSignal.timeout(15_000)
    });
    const pollBody = await parseJsonOrEmpty(pollRes);
    const status = typeof pollBody.status === 'string' ? pollBody.status : '';

    if (pollRes.status === 200 && status === 'approved' && typeof pollBody.token === 'string') {
      const actor = (pollBody.actor ?? {}) as {
        principalId?: string;
        displayName?: string;
        email?: string;
        isSystemAdmin?: boolean;
        authMethod?: string;
      };
      const tokenId = typeof pollBody.tokenId === 'string' ? pollBody.tokenId : undefined;
      const prefix = typeof pollBody.prefix === 'string' ? pollBody.prefix : pollBody.token.slice(0, 12);
      const label = typeof pollBody.label === 'string' ? pollBody.label : defaultLabel;
      const principalId = actor.principalId ?? 'system:admin';
      const displayName = actor.displayName ?? principalId;
      const saved = await saveBridgeCredential(
        {
          bridgeUrl: baseUrl,
          token: pollBody.token,
          tokenId,
          prefix,
          label,
          principalId,
          displayName,
          email: actor.email,
          isSystemAdmin: Boolean(actor.isSystemAdmin),
          authMethod: `cli_browser_${actor.authMethod ?? 'session'}`,
          setDefault: options.setDefault
        },
        options
      );
      return {
        bridgeUrl: baseUrl,
        filePath: saved.filePath,
        ...(tokenId ? { tokenId } : {}),
        prefix,
        label,
        principalId,
        displayName,
        ...(actor.email ? { email: actor.email } : {}),
        isSystemAdmin: Boolean(actor.isSystemAdmin),
        authMethod: saved.entry.authMethod ?? 'cli_browser',
        isDefault: saved.isDefault
      };
    }

    if (pollRes.status === 202 || status === 'pending') {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }

    if (pollRes.status === 403 || status === 'denied') {
      throw new Error(`CLI login request ${userCode} was denied in the browser.`);
    }
    if (pollRes.status === 410 || status === 'expired' || status === 'consumed') {
      throw new Error(`CLI login request ${userCode} expired before approval.`);
    }
    throw new Error(`CLI login polling failed: ${extractBridgeError(pollRes.status, pollBody)}`);
  }

  throw new Error(`Timed out waiting for browser approval of CLI login ${userCode}.`);
}
