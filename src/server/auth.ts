import type { IncomingMessage } from 'node:http';
import { sha256Hex, timingSafeHexEquals } from '../core/hash.js';
import { AuthenticatedPrincipal, PrincipalIdSchema } from '../core/types.js';
import { BridgeError } from '../domain/commands.js';
import { BridgeProjection } from '../projections/bridge-projection.js';
import { GoogleOAuthConfig, GoogleOAuthManager } from './google-oauth.js';
import { LocalAuthConfig, LocalAuthManager } from './local-auth.js';

export interface AuthConfig {
  adminToken?: string;
  allowDevHeaderAuth?: boolean;
  googleOAuth?: GoogleOAuthConfig | GoogleOAuthManager;
  /** Local Email + Password & Device Security Key auth (enabled by default unless explicitly set to `false`). */
  localAuth?: LocalAuthConfig | LocalAuthManager | false;
}

export interface ResolvedAuthConfig {
  adminToken?: string;
  allowDevHeaderAuth: boolean;
  googleOAuth?: GoogleOAuthManager;
  localAuth?: LocalAuthManager;
  googleProvider?: GoogleOAuthManager;
  localProvider?: LocalAuthManager;
}

export function resolveAuthConfig(config?: AuthConfig): ResolvedAuthConfig {
  const googleProvider =
    config?.googleOAuth instanceof GoogleOAuthManager
      ? config.googleOAuth
      : config?.googleOAuth
        ? new GoogleOAuthManager(config.googleOAuth)
        : undefined;

  const localProvider =
    config?.localAuth === false
      ? undefined
      : config?.localAuth instanceof LocalAuthManager
        ? config.localAuth
        : new LocalAuthManager(
            config?.localAuth ??
              (googleProvider ? { adminEmails: Array.from(googleProvider.adminEmails) } : {})
          );

  return {
    adminToken: config?.adminToken,
    allowDevHeaderAuth: Boolean(config?.allowDevHeaderAuth),
    googleOAuth: googleProvider,
    localAuth: localProvider,
    googleProvider,
    localProvider
  };
}

function extractBearerToken(req: IncomingMessage, url: URL): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const trimmed = authHeader.trim();
    if (trimmed.length > 7 && trimmed.slice(0, 6).toLowerCase() === 'bearer') {
      const sep = trimmed.charCodeAt(6);
      if (sep === 32 || sep === 9) {
        const candidate = trimmed.slice(7).trim();
        if (candidate.length > 0) return candidate;
      }
    }
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken && queryToken.trim().length > 0) {
    return queryToken.trim();
  }
  return null;
}

/**
 * Resolves the authenticated principal for REST & SSE requests.
 *
 * Precedence:
 *  1. `Authorization: Bearer <token>` or `?token=<token>` (required for CLI/connectors & bearer EventSource)
 *     - Checked in constant time against configured `adminToken` (if set)
 *     - Looked up via SHA-256 hash in event-sourced `ApiTokenRecord` projection
 *  2. Encrypted HttpOnly Google OAuth 2.0 / OIDC session cookie (`n1b_session`) when Google OAuth is enabled
 *  3. Encrypted HttpOnly Local Auth / Device Security Key session cookie (`n1b_local_session`) when Local Auth is enabled
 *  4. Explicit opt-in dev header (`X-Bridge-Principal` or `?principal=`) when `allowDevHeaderAuth` is true.
 */
export function authenticateRequest(
  req: IncomingMessage,
  url: URL,
  projection: BridgeProjection,
  config: AuthConfig | ResolvedAuthConfig
): AuthenticatedPrincipal {
  const rawBearer = extractBearerToken(req, url);
  const candidateHash = sha256Hex(rawBearer ?? '');

  if (config.adminToken && config.adminToken.length > 0) {
    const expectedHash = sha256Hex(config.adminToken);
    const isAdminMatch = timingSafeHexEquals(candidateHash, expectedHash);
    if (isAdminMatch && rawBearer !== null) {
      return {
        principalId: 'system:admin',
        displayName: 'Bridge System Admin',
        isSystemAdmin: true,
        authMethod: 'admin_token'
      };
    }
  }

  const tokenRecord = projection.findActiveTokenByHash(candidateHash);
  if (tokenRecord && rawBearer !== null) {
    const principal = projection.principals[tokenRecord.principalId];
    return {
      principalId: tokenRecord.principalId,
      displayName: principal?.displayName ?? tokenRecord.principalId,
      ...(principal?.email ? { email: principal.email } : {}),
      isSystemAdmin:
        tokenRecord.principalId === 'system:admin' || principal?.isAdmin === true,
      authMethod: 'api_token'
    };
  }

  if (rawBearer !== null) {
    throw new BridgeError(401, 'INVALID_TOKEN', 'Invalid or revoked API bearer token.');
  }

  const googleProvider =
    config.googleOAuth instanceof GoogleOAuthManager ? config.googleOAuth : undefined;
  const localProvider =
    config.localAuth instanceof LocalAuthManager ? config.localAuth : undefined;

  if (googleProvider) {
    const oauthPrincipal = googleProvider.verifySessionFromRequest(req, projection);
    if (oauthPrincipal) {
      return oauthPrincipal;
    }
  }

  if (localProvider) {
    const localPrincipal = localProvider.verifySessionFromRequest(req, projection);
    if (localPrincipal) {
      return localPrincipal;
    }
  }

  if (googleProvider && googleProvider.hasSessionCookie(req) && !config.allowDevHeaderAuth) {
    throw new BridgeError(
      401,
      'SESSION_EXPIRED',
      'Google OAuth session expired or revoked. Sign in again.'
    );
  }

  if (localProvider && localProvider.hasSessionCookie(req) && !config.allowDevHeaderAuth) {
    throw new BridgeError(
      401,
      'SESSION_EXPIRED',
      'Local session expired or revoked. Sign in again.'
    );
  }

  if (config.allowDevHeaderAuth) {
    const rawHeader = req.headers['x-bridge-principal'];
    const rawPrincipal =
      (typeof rawHeader === 'string' ? rawHeader.trim() : '') ||
      url.searchParams.get('principal')?.trim() ||
      'system:admin';

    const parsed = PrincipalIdSchema.safeParse(rawPrincipal);
    if (!parsed.success) {
      throw new BridgeError(400, 'INVALID_PRINCIPAL', 'Invalid X-Bridge-Principal identifier.');
    }

    const principalId = parsed.data;
    const known = projection.principals[principalId];
    return {
      principalId,
      displayName: known?.displayName ?? (principalId === 'system:admin' ? 'Bridge System Admin' : principalId),
      ...(known?.email ? { email: known.email } : {}),
      isSystemAdmin: principalId === 'system:admin' || known?.isAdmin === true,
      authMethod: 'dev_header'
    };
  }

  throw new BridgeError(
    401,
    'UNAUTHORIZED',
    googleProvider
      ? 'Authentication required. Sign in with your account, Device Key, Google, or Authorization: Bearer <token>.'
      : localProvider
        ? 'Authentication required. Sign in with Email & Password, Device Key, or Authorization: Bearer <token>.'
        : 'Missing authentication credentials. Provide Authorization: Bearer <token>.'
  );
}

/**
 * Non-throwing variant used by `GET /api/v1/auth/status` to inspect active session identity.
 */
export function tryAuthenticateRequest(
  req: IncomingMessage,
  url: URL,
  projection: BridgeProjection,
  config: AuthConfig | ResolvedAuthConfig
): AuthenticatedPrincipal | null {
  try {
    return authenticateRequest(req, url, projection, config);
  } catch {
    return null;
  }
}
