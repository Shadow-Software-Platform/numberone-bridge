import type { IncomingMessage } from 'node:http';
import { sha256Hex, timingSafeHexEquals } from '../core/hash.js';
import { AuthenticatedPrincipal, PrincipalIdSchema } from '../core/types.js';
import { BridgeError } from '../domain/commands.js';
import { BridgeProjection } from '../projections/bridge-projection.js';
import { GoogleOAuthConfig, GoogleOAuthManager } from './google-oauth.js';

export interface AuthConfig {
  adminToken?: string;
  allowDevHeaderAuth?: boolean;
  googleOAuth?: GoogleOAuthConfig | GoogleOAuthManager;
}

export interface ResolvedAuthConfig {
  adminToken?: string;
  allowDevHeaderAuth: boolean;
  googleOAuth?: GoogleOAuthManager;
}

export function resolveAuthConfig(config?: AuthConfig): ResolvedAuthConfig {
  const googleOAuth =
    config?.googleOAuth instanceof GoogleOAuthManager
      ? config.googleOAuth
      : config?.googleOAuth
        ? new GoogleOAuthManager(config.googleOAuth)
        : undefined;

  return {
    adminToken: config?.adminToken,
    allowDevHeaderAuth: Boolean(config?.allowDevHeaderAuth),
    googleOAuth
  };
}

function extractBearerToken(req: IncomingMessage, url: URL): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (m?.[1]) return m[1].trim();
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
 *  2. Signed HttpOnly Google OAuth 2.0 / OIDC session cookie (`n1b_session`) when Google OAuth is enabled
 *     - Verified via HMAC-SHA256, expiry, server revocation list, and active `adminEmails` / allowlist policy
 *  3. Explicit opt-in dev header (`X-Bridge-Principal` or `?principal=`) when `allowDevHeaderAuth` is true.
 */
export function authenticateRequest(
  req: IncomingMessage,
  url: URL,
  projection: BridgeProjection,
  config: AuthConfig | ResolvedAuthConfig
): AuthenticatedPrincipal {
  const token = extractBearerToken(req, url);

  if (token) {
    if (config.adminToken && config.adminToken.length > 0) {
      const providedHash = sha256Hex(token);
      const expectedHash = sha256Hex(config.adminToken);
      if (timingSafeHexEquals(providedHash, expectedHash)) {
        return {
          principalId: 'system:admin',
          displayName: 'Bridge System Admin',
          isSystemAdmin: true,
          authMethod: 'admin_token'
        };
      }
    }

    const tokenHash = sha256Hex(token);
    const tokenRecord = projection.findActiveTokenByHash(tokenHash);
    if (tokenRecord) {
      const principal = projection.principals[tokenRecord.principalId];
      return {
        principalId: tokenRecord.principalId,
        displayName: principal?.displayName ?? tokenRecord.principalId,
        ...(principal?.email ? { email: principal.email } : {}),
        isSystemAdmin: tokenRecord.principalId === 'system:admin',
        authMethod: 'api_token'
      };
    }

    throw new BridgeError(401, 'INVALID_TOKEN', 'Invalid or revoked API bearer token.');
  }

  const oauthManager =
    config.googleOAuth instanceof GoogleOAuthManager ? config.googleOAuth : undefined;

  if (oauthManager) {
    const oauthPrincipal = oauthManager.verifySessionFromRequest(req, projection);
    if (oauthPrincipal) {
      return oauthPrincipal;
    }
    if (oauthManager.hasSessionCookie(req) && !config.allowDevHeaderAuth) {
      throw new BridgeError(
        401,
        'SESSION_EXPIRED',
        'Google OAuth session expired or revoked. Sign in with Google again.'
      );
    }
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
      isSystemAdmin: principalId === 'system:admin',
      authMethod: 'dev_header'
    };
  }

  throw new BridgeError(
    401,
    'UNAUTHORIZED',
    oauthManager
      ? 'Authentication required. Sign in with Google or provide Authorization: Bearer <token>.'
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
