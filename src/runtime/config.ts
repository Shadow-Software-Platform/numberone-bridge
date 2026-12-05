import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CookieSecureMode,
  DEFAULT_ADMIN_EMAILS,
  GoogleOAuthConfig,
  normalizeDomainList,
  normalizeEmailList
} from '../server/google-oauth.js';
import type { LocalAuthConfig } from '../server/local-auth.js';

export const DEFAULT_BRIDGE_PORT = 8080;
export const VIEWER_PRODUCT_NAME = 'bridge-main-viewer';

export type DeploymentPlatform =
  | 'cloud-foundry'
  | 'aws-ecs'
  | 'kubernetes'
  | 'gcp-cloud-run'
  | 'azure-container-apps'
  | 'windows-service'
  | 'linux-systemd'
  | 'docker'
  | 'standalone';

export type LogFormat = 'text' | 'json';

export interface CloudFoundryContext {
  applicationId?: string;
  applicationName?: string;
  applicationUris: string[];
  spaceName?: string;
  organizationName?: string;
  instanceIndex?: number;
  instanceGuid?: string;
  volumeMountDir?: string;
}

export interface RuntimePlatformInfo {
  platform: DeploymentPlatform;
  osPlatform: NodeJS.Platform;
  inContainer: boolean;
  isServiceMode: boolean;
  cloudFoundry?: CloudFoundryContext;
}

export interface BridgeTlsConfig {
  certPath: string;
  keyPath: string;
  caPath?: string;
  requestClientCert?: boolean;
}

export interface BridgeGoogleOAuthConfigFile {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  adminEmails?: string[];
  allowedEmails?: string[];
  allowedDomains?: string[];
  allowAnyEmail?: boolean;
  sessionSecret?: string;
  sessionTtlSeconds?: number;
  cookieSecure?: CookieSecureMode;
}

export interface BridgeLocalAuthConfigFile {
  enabled?: boolean;
  adminEmails?: string[];
  adminPasswordHash?: string;
  sessionSecret?: string;
  sessionTtlSeconds?: number;
  cookieSecure?: CookieSecureMode;
}

export interface BridgeServiceConfigFile {
  host?: string;
  port?: number;
  dataDir?: string;
  adminToken?: string;
  allowDevHeaderAuth?: boolean;
  localAuth?: BridgeLocalAuthConfigFile | false;
  googleOAuth?: BridgeGoogleOAuthConfigFile;
  adminEmails?: string[];
  adminPasswordHash?: string;
  serveUi?: boolean;
  uiDir?: string;
  corsOrigin?: string;
  basePath?: string;
  trustProxy?: boolean;
  enableSimulator?: boolean;
  heartbeatMs?: number;
  maxClientQueue?: number;
  maxBodyBytes?: number;
  maxDecompressedBodyBytes?: number;
  snapshotInterval?: number;
  shutdownDrainMs?: number;
  logFormat?: LogFormat;
  logFile?: string;
  pidFile?: string;
  metricsPublic?: boolean;
  tls?: BridgeTlsConfig;
}

export interface ResolvedBridgeServiceConfig {
  host: string;
  port: number;
  dataDir: string;
  adminToken?: string;
  allowDevHeaderAuth: boolean;
  localAuth: LocalAuthConfig | false;
  googleOAuth?: GoogleOAuthConfig;
  serveUi: boolean;
  uiDir?: string;
  corsOrigin?: string;
  basePath: string;
  trustProxy: boolean;
  enableSimulator: boolean;
  demo: boolean;
  heartbeatMs: number;
  maxClientQueue: number;
  maxBodyBytes?: number;
  maxDecompressedBodyBytes?: number;
  snapshotInterval: number;
  shutdownDrainMs: number;
  logFormat: LogFormat;
  logFile?: string;
  pidFile?: string;
  metricsPublic: boolean;
  tls?: BridgeTlsConfig;
  platformInfo: RuntimePlatformInfo;
}

export function stripTrailingSlashes(input: string): string {
  let end = input.length;
  while (end > 0 && input.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return input.slice(0, end);
}

export function normalizeBasePath(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '/') return '';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return stripTrailingSlashes(withLeading);
}

export function parseCloudFoundryContext(
  env: NodeJS.ProcessEnv = process.env
): CloudFoundryContext | undefined {
  if (!env.VCAP_APPLICATION && !env.CF_INSTANCE_GUID) {
    return undefined;
  }

  let appObj: Record<string, unknown> = {};
  if (env.VCAP_APPLICATION) {
    try {
      const parsed = JSON.parse(env.VCAP_APPLICATION) as unknown;
      if (parsed && typeof parsed === 'object') {
        appObj = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed VCAP_APPLICATION
    }
  }

  let volumeMountDir: string | undefined;
  if (env.VCAP_SERVICES) {
    try {
      const parsed = JSON.parse(env.VCAP_SERVICES) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        outer: for (const bindings of Object.values(parsed)) {
          if (!Array.isArray(bindings)) continue;
          for (const binding of bindings) {
            if (!binding || typeof binding !== 'object') continue;
            const mounts = (binding as { volume_mounts?: unknown }).volume_mounts;
            if (!Array.isArray(mounts)) continue;
            for (const mount of mounts) {
              const containerDir = (mount as { container_dir?: unknown })?.container_dir;
              if (typeof containerDir === 'string' && containerDir.trim().length > 0) {
                volumeMountDir = containerDir.trim();
                break outer;
              }
            }
          }
        }
      }
    } catch {
      // Ignore malformed VCAP_SERVICES
    }
  }

  const rawUris = appObj.application_uris ?? appObj.uris;
  const applicationUris = Array.isArray(rawUris)
    ? rawUris.filter((u): u is string => typeof u === 'string')
    : [];

  const instanceIndexRaw =
    env.CF_INSTANCE_INDEX ??
    (typeof appObj.instance_index === 'number' ? String(appObj.instance_index) : undefined);
  const parsedIdx = instanceIndexRaw !== undefined ? Number.parseInt(instanceIndexRaw, 10) : NaN;

  return {
    applicationId: typeof appObj.application_id === 'string' ? appObj.application_id : undefined,
    applicationName:
      typeof appObj.application_name === 'string'
        ? appObj.application_name
        : typeof appObj.name === 'string'
          ? appObj.name
          : undefined,
    applicationUris,
    spaceName: typeof appObj.space_name === 'string' ? appObj.space_name : undefined,
    organizationName:
      typeof appObj.organization_name === 'string' ? appObj.organization_name : undefined,
    instanceIndex: Number.isFinite(parsedIdx) ? parsedIdx : undefined,
    instanceGuid: env.CF_INSTANCE_GUID ?? undefined,
    volumeMountDir
  };
}

export function detectDeploymentEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  osPlatform: NodeJS.Platform = process.platform,
  serviceFlag = false
): RuntimePlatformInfo {
  const cf = parseCloudFoundryContext(env);
  if (cf) {
    return {
      platform: 'cloud-foundry',
      osPlatform,
      inContainer: true,
      isServiceMode: true,
      cloudFoundry: cf
    };
  }

  if (env.ECS_CONTAINER_METADATA_URI_V4 || env.ECS_CONTAINER_METADATA_URI || env.AWS_EXECUTION_ENV?.startsWith('AWS_ECS')) {
    return {
      platform: 'aws-ecs',
      osPlatform,
      inContainer: true,
      isServiceMode: true
    };
  }

  if (env.KUBERNETES_SERVICE_HOST) {
    return {
      platform: 'kubernetes',
      osPlatform,
      inContainer: true,
      isServiceMode: true
    };
  }

  if (env.K_SERVICE || env.CLOUD_RUN_JOB) {
    return {
      platform: 'gcp-cloud-run',
      osPlatform,
      inContainer: true,
      isServiceMode: true
    };
  }

  if (env.CONTAINER_APP_NAME || env.CONTAINER_APP_REVISION) {
    return {
      platform: 'azure-container-apps',
      osPlatform,
      inContainer: true,
      isServiceMode: true
    };
  }

  const explicitService =
    serviceFlag || env.BRIDGE_SERVICE_MODE === 'true' || env.BRIDGE_SERVICE_MODE === '1';

  if (osPlatform === 'win32' && (explicitService || env.WINSW_SERVICE_ID || env.NSSM_SERVICE_NAME)) {
    return {
      platform: 'windows-service',
      osPlatform,
      inContainer: false,
      isServiceMode: true
    };
  }

  if (osPlatform === 'linux' && (explicitService || env.INVOCATION_ID || env.JOURNAL_STREAM)) {
    return {
      platform: 'linux-systemd',
      osPlatform,
      inContainer: false,
      isServiceMode: true
    };
  }

  if (env.BRIDGE_CONTAINER === 'true' || env.CONTAINER === 'docker' || env.container === 'podman') {
    return {
      platform: 'docker',
      osPlatform,
      inContainer: true,
      isServiceMode: true
    };
  }

  return {
    platform: 'standalone',
    osPlatform,
    inContainer: false,
    isServiceMode: explicitService
  };
}

export async function loadConfigFile(configPath: string): Promise<BridgeServiceConfigFile> {
  const raw = await fsp.readFile(path.resolve(configPath), 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid Bridge config file at ${configPath}: expected a JSON object.`);
  }
  return parsed as BridgeServiceConfigFile;
}

function flagString(
  flags: Record<string, string | boolean>,
  key: string
): string | undefined {
  const val = flags[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function flagBool(
  flags: Record<string, string | boolean>,
  key: string
): boolean | undefined {
  const val = flags[key];
  if (val === true || val === 'true' || val === '1') return true;
  if (val === false || val === 'false' || val === '0') return false;
  return undefined;
}

function envBool(env: NodeJS.ProcessEnv, key: string): boolean | undefined {
  const raw = env[key];
  if (raw === undefined || raw === '') return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return undefined;
}

function parsePort(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 0 || n > 65535) return undefined;
  return n;
}

function parsePositiveInt(raw: string | number | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = typeof raw === 'number' ? raw : Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function defaultDataDirForPlatform(
  platformInfo: RuntimePlatformInfo,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (platformInfo.cloudFoundry?.volumeMountDir) {
    return path.join(platformInfo.cloudFoundry.volumeMountDir, 'numberone-bridge');
  }
  if (platformInfo.platform === 'windows-service') {
    const progData = env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData';
    return path.join(progData, 'NumberOneBridge', 'data');
  }
  if (platformInfo.platform === 'linux-systemd') {
    return '/var/lib/numberone-bridge';
  }
  if (platformInfo.inContainer) {
    return '/data';
  }
  return './.bridge-data';
}

export async function resolveBridgeServiceConfig(options: {
  flags?: Record<string, string | boolean>;
  env?: NodeJS.ProcessEnv;
  osPlatform?: NodeJS.Platform;
}): Promise<ResolvedBridgeServiceConfig> {
  const flags = options.flags ?? {};
  const env = options.env ?? process.env;
  const osPlatform = options.osPlatform ?? process.platform;

  const configFilePath = flagString(flags, 'config') ?? env.BRIDGE_CONFIG_FILE;
  const fileCfg: BridgeServiceConfigFile = configFilePath
    ? await loadConfigFile(configFilePath)
    : {};

  const serviceFlag = flagBool(flags, 'service') ?? false;
  const platformInfo = detectDeploymentEnvironment(env, osPlatform, serviceFlag);
  const demo = flagBool(flags, 'demo') ?? envBool(env, 'BRIDGE_DEMO') ?? false;

  // Port precedence: --port > BRIDGE_PORT > PORT (Cloud Foundry / Cloud Run / ACA / PaaS) > config file > 8080 default
  const port =
    parsePort(flagString(flags, 'port')) ??
    parsePort(env.BRIDGE_PORT) ??
    parsePort(env.PORT) ??
    parsePort(fileCfg.port) ??
    DEFAULT_BRIDGE_PORT;

  // Host precedence: --host > BRIDGE_HOST > config file > 0.0.0.0 in service/cloud/container else 127.0.0.1
  const defaultHost =
    platformInfo.inContainer || platformInfo.isServiceMode || Boolean(env.PORT)
      ? '0.0.0.0'
      : '127.0.0.1';
  const host = flagString(flags, 'host') ?? env.BRIDGE_HOST ?? fileCfg.host ?? defaultHost;

  const dataDir =
    flagString(flags, 'data-dir') ??
    env.BRIDGE_DATA_DIR ??
    fileCfg.dataDir ??
    defaultDataDirForPlatform(platformInfo, env);

  const adminToken =
    flagString(flags, 'admin-token') ?? env.BRIDGE_ADMIN_TOKEN ?? fileCfg.adminToken;

  const allowDevHeaderAuth =
    demo ||
    (flagBool(flags, 'dev-auth') ??
      envBool(env, 'BRIDGE_ALLOW_DEV_HEADER_AUTH') ??
      fileCfg.allowDevHeaderAuth ??
      false);

  const apiOnly = flagBool(flags, 'api-only');
  const serveUi =
    apiOnly === true
      ? false
      : (envBool(env, 'BRIDGE_SERVE_UI') ?? fileCfg.serveUi ?? true);

  const uiDir =
    flagString(flags, 'ui-dir') ??
    flagString(flags, 'viewer-dir') ??
    env.BRIDGE_VIEWER_DIR ??
    env.BRIDGE_UI_DIR ??
    fileCfg.uiDir;

  const corsOrigin =
    flagString(flags, 'cors-origin') ?? env.BRIDGE_CORS_ORIGIN ?? fileCfg.corsOrigin;

  const basePath = normalizeBasePath(
    flagString(flags, 'base-path') ?? env.BRIDGE_BASE_PATH ?? fileCfg.basePath
  );

  const trustProxy =
    flagBool(flags, 'trust-proxy') ??
    envBool(env, 'BRIDGE_TRUST_PROXY') ??
    fileCfg.trustProxy ??
    (platformInfo.inContainer || platformInfo.platform === 'cloud-foundry');

  const enableSimulator =
    demo ||
    (flagBool(flags, 'simulator') ??
      envBool(env, 'BRIDGE_ENABLE_SIMULATOR') ??
      fileCfg.enableSimulator ??
      false);

  const heartbeatMs = parsePositiveInt(
    flagString(flags, 'heartbeat-ms') ?? env.BRIDGE_SSE_HEARTBEAT_MS ?? fileCfg.heartbeatMs,
    demo ? 5000 : 15000
  );

  const maxClientQueue = parsePositiveInt(
    env.BRIDGE_SSE_MAX_CLIENT_QUEUE ?? fileCfg.maxClientQueue,
    256
  );

  const rawMaxBodyBytes =
    flagString(flags, 'max-body-bytes') ?? env.BRIDGE_MAX_BODY_BYTES ?? fileCfg.maxBodyBytes;
  const maxBodyBytes =
    rawMaxBodyBytes !== undefined && rawMaxBodyBytes !== ''
      ? Math.max(4096, parsePositiveInt(rawMaxBodyBytes, 16 * 1024 * 1024))
      : undefined;

  const rawMaxDecompressedBodyBytes =
    flagString(flags, 'max-decompressed-body-bytes') ??
    env.BRIDGE_MAX_DECOMPRESSED_BODY_BYTES ??
    fileCfg.maxDecompressedBodyBytes;
  const maxDecompressedBodyBytes =
    rawMaxDecompressedBodyBytes !== undefined && rawMaxDecompressedBodyBytes !== ''
      ? Math.max(4096, parsePositiveInt(rawMaxDecompressedBodyBytes, 32 * 1024 * 1024))
      : undefined;

  const snapshotInterval = parsePositiveInt(
    env.BRIDGE_SNAPSHOT_INTERVAL ?? fileCfg.snapshotInterval,
    500
  );

  const shutdownDrainMs = parsePositiveInt(
    flagString(flags, 'drain-ms') ?? env.BRIDGE_SHUTDOWN_DRAIN_MS ?? fileCfg.shutdownDrainMs,
    platformInfo.inContainer ? 1500 : 0
  );

  const logFormatRaw =
    flagString(flags, 'log-format') ?? env.BRIDGE_LOG_FORMAT ?? fileCfg.logFormat;
  const logFormat: LogFormat =
    logFormatRaw === 'json' || logFormatRaw === 'text'
      ? logFormatRaw
      : platformInfo.inContainer || platformInfo.isServiceMode
        ? 'json'
        : 'text';

  const logFile = flagString(flags, 'log-file') ?? env.BRIDGE_LOG_FILE ?? fileCfg.logFile;
  const pidFile = flagString(flags, 'pid-file') ?? env.BRIDGE_PID_FILE ?? fileCfg.pidFile;

  const metricsPublic =
    flagBool(flags, 'metrics-public') ??
    envBool(env, 'BRIDGE_METRICS_PUBLIC') ??
    fileCfg.metricsPublic ??
    false;

  const tlsCert = flagString(flags, 'tls-cert') ?? env.BRIDGE_TLS_CERT ?? fileCfg.tls?.certPath;
  const tlsKey = flagString(flags, 'tls-key') ?? env.BRIDGE_TLS_KEY ?? fileCfg.tls?.keyPath;
  const tlsCa = flagString(flags, 'tls-ca') ?? env.BRIDGE_TLS_CA ?? fileCfg.tls?.caPath;
  const requestClientCert =
    flagBool(flags, 'tls-client-cert') ??
    envBool(env, 'BRIDGE_TLS_CLIENT_CERT') ??
    fileCfg.tls?.requestClientCert ??
    false;

  const tls: BridgeTlsConfig | undefined =
    tlsCert && tlsKey
      ? {
          certPath: tlsCert,
          keyPath: tlsKey,
          caPath: tlsCa,
          requestClientCert
        }
      : undefined;

  const parseListString = (raw?: string): string[] | undefined => {
    if (!raw || raw.trim().length === 0) return undefined;
    const parts = raw
      .split(/[,\s;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.length > 0 ? parts : undefined;
  };

  const fileLocalAuth =
    fileCfg.localAuth && typeof fileCfg.localAuth === 'object' ? fileCfg.localAuth : undefined;

  const rawAdminEmails =
    parseListString(flagString(flags, 'admin-emails')) ??
    parseListString(flagString(flags, 'admin-email')) ??
    parseListString(env.BRIDGE_ADMIN_EMAILS) ??
    parseListString(env.BRIDGE_ADMIN_EMAIL) ??
    fileLocalAuth?.adminEmails ??
    fileCfg.googleOAuth?.adminEmails ??
    fileCfg.adminEmails;
  const normalizedAdminEmails = normalizeEmailList(rawAdminEmails);
  const adminEmails =
    normalizedAdminEmails.length > 0 ? normalizedAdminEmails : [...DEFAULT_ADMIN_EMAILS];

  const sessionSecret =
    flagString(flags, 'session-secret') ??
    (env.BRIDGE_SESSION_SECRET?.trim() || undefined) ??
    (env.BRIDGE_OAUTH_SESSION_SECRET?.trim() || undefined) ??
    fileLocalAuth?.sessionSecret?.trim() ??
    fileCfg.googleOAuth?.sessionSecret?.trim();
  const sessionTtlRaw =
    flagString(flags, 'session-ttl') ??
    env.BRIDGE_SESSION_TTL_SECONDS ??
    env.BRIDGE_OAUTH_SESSION_TTL_SECONDS ??
    fileLocalAuth?.sessionTtlSeconds ??
    fileCfg.googleOAuth?.sessionTtlSeconds;
  const sessionTtlSeconds =
    sessionTtlRaw !== undefined && sessionTtlRaw !== ''
      ? parsePositiveInt(sessionTtlRaw, 7 * 24 * 3600)
      : undefined;
  const cookieSecureRaw = (
    flagString(flags, 'cookie-secure') ??
    flagString(flags, 'oauth-cookie-secure') ??
    env.BRIDGE_COOKIE_SECURE ??
    env.BRIDGE_OAUTH_COOKIE_SECURE ??
    fileLocalAuth?.cookieSecure ??
    fileCfg.googleOAuth?.cookieSecure ??
    'auto'
  )
    .trim()
    .toLowerCase();
  const cookieSecure: CookieSecureMode =
    cookieSecureRaw === 'true' || cookieSecureRaw === '1'
      ? 'true'
      : cookieSecureRaw === 'false' || cookieSecureRaw === '0'
        ? 'false'
        : 'auto';

  const noLocalAuth = flagBool(flags, 'no-local-auth') === true;
  const localAuthEnabled = noLocalAuth
    ? false
    : (flagBool(flags, 'local-auth') ??
      envBool(env, 'BRIDGE_LOCAL_AUTH') ??
      (fileCfg.localAuth === false ? false : fileLocalAuth?.enabled) ??
      true);

  const adminPassword =
    flagString(flags, 'admin-password') ??
    (env.BRIDGE_ADMIN_PASSWORD?.trim() || undefined);
  const rawAdminPasswordHash =
    flagString(flags, 'admin-password-hash') ??
    (env.BRIDGE_ADMIN_PASSWORD_HASH?.trim() || undefined) ??
    fileLocalAuth?.adminPasswordHash?.trim() ??
    fileCfg.adminPasswordHash?.trim();
  const adminPasswordHash = rawAdminPasswordHash?.replace(/^(['"])(.*)\1$/, '$2');

  const localAuth: LocalAuthConfig | false = localAuthEnabled
    ? {
        adminEmails,
        ...(adminPassword ? { adminPassword } : {}),
        ...(adminPasswordHash ? { adminPasswordHash } : {}),
        ...(sessionSecret ? { sessionSecret } : {}),
        ...(sessionTtlSeconds !== undefined ? { sessionTtlSeconds } : {}),
        cookieSecure
      }
    : false;

  const googleClientId =
    flagString(flags, 'google-client-id') ??
    (env.BRIDGE_GOOGLE_CLIENT_ID?.trim() || undefined) ??
    fileCfg.googleOAuth?.clientId?.trim();
  const googleClientSecret =
    flagString(flags, 'google-client-secret') ??
    (env.BRIDGE_GOOGLE_CLIENT_SECRET?.trim() || undefined) ??
    fileCfg.googleOAuth?.clientSecret?.trim();

  if (googleClientSecret && !googleClientId) {
    throw new Error(
      'Incomplete Google OAuth configuration: BRIDGE_GOOGLE_CLIENT_ID (--google-client-id) is required when BRIDGE_GOOGLE_CLIENT_SECRET is set.'
    );
  }

  let googleOAuth: GoogleOAuthConfig | undefined;
  if (googleClientId) {
    const allowedEmails = normalizeEmailList(
      parseListString(flagString(flags, 'google-allowed-emails')) ??
        parseListString(env.BRIDGE_GOOGLE_ALLOWED_EMAILS) ??
        fileCfg.googleOAuth?.allowedEmails
    );
    const allowedDomains = normalizeDomainList(
      parseListString(flagString(flags, 'google-allowed-domains')) ??
        parseListString(env.BRIDGE_GOOGLE_ALLOWED_DOMAINS) ??
        fileCfg.googleOAuth?.allowedDomains
    );
    const allowAnyEmail =
      flagBool(flags, 'google-allow-any-email') ??
      envBool(env, 'BRIDGE_GOOGLE_ALLOW_ANY_EMAIL') ??
      fileCfg.googleOAuth?.allowAnyEmail ??
      false;
    const redirectUri =
      flagString(flags, 'google-redirect-uri') ??
      (env.BRIDGE_GOOGLE_REDIRECT_URI?.trim() || undefined) ??
      fileCfg.googleOAuth?.redirectUri?.trim();

    googleOAuth = {
      clientId: googleClientId,
      ...(googleClientSecret ? { clientSecret: googleClientSecret } : {}),
      ...(redirectUri ? { redirectUri } : {}),
      adminEmails,
      ...(allowedEmails.length > 0 ? { allowedEmails } : {}),
      ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
      allowAnyEmail,
      ...(sessionSecret ? { sessionSecret } : {}),
      ...(sessionTtlSeconds !== undefined ? { sessionTtlSeconds } : {}),
      cookieSecure
    };
  }

  return {
    host,
    port,
    dataDir,
    adminToken,
    allowDevHeaderAuth,
    localAuth,
    ...(googleOAuth ? { googleOAuth } : {}),
    serveUi,
    uiDir,
    corsOrigin,
    basePath,
    trustProxy,
    enableSimulator,
    demo,
    heartbeatMs,
    maxClientQueue,
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(maxDecompressedBodyBytes !== undefined ? { maxDecompressedBodyBytes } : {}),
    snapshotInterval,
    shutdownDrainMs,
    logFormat,
    logFile,
    pidFile,
    metricsPublic,
    tls,
    platformInfo
  };
}
