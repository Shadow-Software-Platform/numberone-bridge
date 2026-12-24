import { createPublicKey, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { hashObject, sha256Hex } from '../core/hash.js';
import { isPasswordHash } from '../core/password.js';
import { redactSecrets } from '../core/redactor.js';
import {
  ARCHIVED_CATEGORY_NAME,
  ARCHIVED_CATEGORY_SLUG,
  AppendBridgeEventInput,
  AuthenticatedPrincipal,
  BridgeEvent,
  ChainIntegrityStatus,
  classifyNumberOneEvent,
  GroupRole,
  GroupRoleSchema,
  isArchivedSystemGroup,
  NUMBERONE_EVENT_TYPES,
  NumberOneActorSchema,
  NumberOneStreamEvent,
  NumberOneStreamEventSchema,
  PrincipalIdSchema,
  PromptTraceView,
  RepoRole,
  RepoRoleSchema,
  SlugSchema,
  StreamAgentKind,
  StreamAgentMeta,
  StreamAgentStatus,
  StreamEnrichmentMeta,
  StreamEventTelemetryDetail,
  StreamTaskKind,
  StreamTaskMeta,
  StreamTaskPhase,
  StreamTaskStatus,
  StreamToolCallTelemetry,
  TenantRole,
  TenantRoleSchema
} from '../core/types.js';
import { generateUlid } from '../core/ulid.js';
import { BridgeProjection } from '../projections/bridge-projection.js';
import {
  canCreateGroupInTenant,
  canIngestRepo,
  canManageGroup,
  canManageTenant,
  canRegisterRepoInGroup,
  evaluateRepoAuthority
} from './rbac.js';

export class BridgeError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'BridgeError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const RegisterPrincipalInputSchema = z
  .object({
    principalId: PrincipalIdSchema.optional(),
    displayName: z.string().min(1).max(120),
    kind: z.enum(['human', 'service', 'system']).default('human'),
    email: z.string().email().optional(),
    isAdmin: z.boolean().optional()
  })
  .refine((data) => Boolean(data.principalId || data.email), {
    message: 'Provide either principalId or email.'
  });

export const UpdatePrincipalInputSchema = z.object({
  displayName: z.string().min(1).max(120).optional(),
  kind: z.enum(['human', 'service', 'system']).optional(),
  email: z.union([z.string().email(), z.literal(''), z.null()]).optional(),
  isAdmin: z.boolean().optional()
});

export const IssueTokenInputSchema = z.object({
  principalId: PrincipalIdSchema,
  label: z.string().min(1).max(80).default('default'),
  scopes: z.array(z.string().min(1)).default(['*'])
});

export const RegisterDeviceKeyInputSchema = z.object({
  principalId: PrincipalIdSchema.optional(),
  deviceName: z.string().min(1).max(120).default('This Device'),
  keyType: z.enum(['ecdsa_p256', 'secret_key']).default('ecdsa_p256'),
  publicKeySpki: z.string().min(40).max(2048).optional()
});

export const CreateTenantInputSchema = z.object({
  slug: SlugSchema,
  name: z.string().min(2).max(120),
  description: z.string().max(500).default(''),
  ownerId: PrincipalIdSchema.optional()
});

export const UpdateTenantInputSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  description: z.string().max(500).optional()
});

export const MergeTenantInputSchema = z.object({
  targetTenantId: z.string().min(2).max(120)
});

export const GrantTenantRoleInputSchema = z.object({
  principalId: PrincipalIdSchema,
  role: TenantRoleSchema
});

export const CreateGroupInputSchema = z.object({
  slug: SlugSchema,
  name: z.string().min(2).max(120),
  description: z.string().max(500).default(''),
  ownerId: PrincipalIdSchema.optional()
});

export const UpdateGroupInputSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  description: z.string().max(500).optional()
});

export const GrantGroupRoleInputSchema = z.object({
  principalId: PrincipalIdSchema,
  role: GroupRoleSchema
});

export const RegisterRepoInputSchema = z.object({
  slug: SlugSchema,
  name: z.string().min(2).max(120),
  description: z.string().max(500).default(''),
  ownerId: PrincipalIdSchema.optional(),
  remoteUrl: z.string().url().optional(),
  workspaceId: z.string().min(2).max(120).optional(),
  defaultBranch: z.string().min(1).max(80).default('main'),
  tags: z.array(z.string().min(1).max(40)).max(24).default([])
});

export const UpdateRepoInputSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  description: z.string().max(500).optional(),
  remoteUrl: z.string().url().optional(),
  defaultBranch: z.string().min(1).max(80).optional(),
  tags: z.array(z.string().min(1).max(40)).max(24).optional()
});

export const TransferRepoOwnershipInputSchema = z.object({
  newOwnerId: PrincipalIdSchema,
  previousOwnerRole: z.enum(['owner', 'reader', 'none']).default('reader')
});

export const MoveRepoInputSchema = z.object({
  targetGroupId: z.string().min(2).max(120)
});

export const MergeRepoInputSchema = z.object({
  targetRepoId: z.string().min(2).max(120)
});

export const GrantRepoRoleInputSchema = z.object({
  principalId: PrincipalIdSchema,
  role: RepoRoleSchema
});

/**
 * Supports either a canonical signed `@shadow-software-platform/numberone` v1 `StreamEvent` OR a lightweight
 * event envelope (which the Bridge signs/chains for local ingestion convenience).
 */
export const LightweightStreamEventInputSchema = z
  .object({
    sourceEventId: z.string().min(4).max(160).optional(),
    type: z.enum(NUMBERONE_EVENT_TYPES),
    summary: z.string().min(1).max(1000).optional(),
    actor: NumberOneActorSchema.optional(),
    harness: z.string().min(1).max(80).default('cli'),
    sessionId: z.string().min(1).max(120).optional(),
    causationId: z.string().min(1).max(120).optional(),
    correlationId: z.string().min(1).max(120).optional(),
    tags: z.array(z.string().min(1).max(60)).max(32).default([]),
    affectedPaths: z.array(z.string().min(1).max(260)).max(100).default([]),
    payload: z.record(z.string(), z.unknown()).default({}),
    promptId: z.string().min(1).max(120).optional(),
    input: z.string().max(16_000).optional(),
    inference: z.string().max(16_000).optional(),
    thinking: z.string().max(16_000).optional(),
    output: z.string().max(16_000).optional(),
    model: z.string().min(1).max(120).optional(),
    latencyMs: z.number().nonnegative().max(3_600_000).optional(),
    inputTokens: z.number().int().nonnegative().max(100_000_000).optional(),
    outputTokens: z.number().int().nonnegative().max(100_000_000).optional(),
    cacheReadTokens: z.number().int().nonnegative().max(100_000_000).optional(),
    stepIndex: z.number().int().nonnegative().max(1_000_000).optional(),
    linesAdded: z.number().int().nonnegative().max(10_000_000).optional(),
    linesRemoved: z.number().int().nonnegative().max(10_000_000).optional(),
    timestamp: z.string().optional()
  })
  .refine(
    (data) =>
      Boolean(
        (data.summary && data.summary.trim().length > 0) ||
          (data.input && data.input.trim().length > 0) ||
          (data.inference && data.inference.trim().length > 0) ||
          (data.thinking && data.thinking.trim().length > 0) ||
          (data.output && data.output.trim().length > 0)
      ),
    { message: 'Provide either summary or at least one prompt field (input, inference/thinking, output).' }
  );

/**
 * Linear-time canonical slug comparison key (treats `-`, `_`, and `.` separators equivalently)
 * so slugs like `shadow_software`, `shadow.software`, and `shadow-software` never create duplicates.
 */
export function canonicalizeBridgeSlug(raw: string): string {
  const lower = raw.trim().toLowerCase();
  let out = '';
  let prevDash = false;
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i]!;
    const code = ch.charCodeAt(0);
    const isAlnum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlnum) {
      out += ch;
      prevDash = false;
    } else if (out.length > 0 && !prevDash) {
      out += '-';
      prevDash = true;
    }
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  return out;
}

/**
 * Case- and whitespace-normalized display name key for entity deduplication.
 */
export function normalizeEntityNameKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Canonical remote repository URL key (protocol/host/path normalized, stripping credentials, `.git`, and trailing `/`).
 */
export function normalizeRemoteUrlKey(raw?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    let pathname = parsed.pathname.toLowerCase();
    while (pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    if (pathname.endsWith('.git')) pathname = pathname.slice(0, -4);
    while (pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    return host && pathname ? `${host}${pathname}` : '';
  } catch {
    return trimmed.toLowerCase();
  }
}

function isRepoEffectivelyActive(projection: BridgeProjection, repoId: string): boolean {
  const repo = projection.repos[repoId];
  if (!repo || repo.status !== 'active') return false;
  const tenant = projection.tenants[repo.tenantId];
  if (!tenant || tenant.status !== 'active') return false;
  const group = projection.groups[repo.groupId];
  if (!group || group.status !== 'active') return false;
  return true;
}

export const IngestStreamPayloadSchema = z.union([
  z.object({
    events: z.array(z.union([NumberOneStreamEventSchema, LightweightStreamEventInputSchema])).min(1).max(500)
  }),
  NumberOneStreamEventSchema,
  LightweightStreamEventInputSchema
]);

const MAX_PROMPT_TRACE_FIELD_CHARS = 8000;

function sanitizePromptField(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const redacted = redactSecrets(trimmed);
  if (redacted.length <= MAX_PROMPT_TRACE_FIELD_CHARS) return redacted;
  return `${redacted.slice(0, MAX_PROMPT_TRACE_FIELD_CHARS - 1).trimEnd()}…`;
}

export function extractPromptTraceFromEvent(event: NumberOneStreamEvent): PromptTraceView | undefined {
  const payload = event.payload ?? {};
  const nested =
    payload.promptTrace && typeof payload.promptTrace === 'object' && !Array.isArray(payload.promptTrace)
      ? (payload.promptTrace as Record<string, unknown>)
      : undefined;

  const input = sanitizePromptField(nested?.input ?? payload.input ?? payload.prompt);
  const inference = sanitizePromptField(
    nested?.inference ??
      nested?.thinking ??
      nested?.thought ??
      payload.inference ??
      payload.thinking ??
      (event.type === 'chat.thinking' ? payload.thought : undefined)
  );
  const output = sanitizePromptField(nested?.output ?? payload.output ?? payload.response);

  if (!input && !inference && !output) return undefined;

  const rawPromptId = nested?.promptId ?? payload.promptId;
  const promptId =
    typeof rawPromptId === 'string' && rawPromptId.trim().length > 0
      ? rawPromptId.trim().slice(0, 120)
      : undefined;
  const rawModel = nested?.model ?? payload.model;
  const model =
    typeof rawModel === 'string' && rawModel.trim().length > 0
      ? rawModel.trim().slice(0, 120)
      : undefined;
  const rawLatency = nested?.latencyMs ?? payload.latencyMs;
  const latencyMs =
    typeof rawLatency === 'number' && Number.isFinite(rawLatency) && rawLatency >= 0
      ? Math.round(rawLatency)
      : undefined;

  return {
    ...(promptId ? { promptId } : {}),
    ...(input ? { input } : {}),
    ...(inference ? { inference } : {}),
    ...(output ? { output } : {}),
    ...(model ? { model } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {})
  };
}

/**
 * Recomputes upstream `@shadow-software-platform/numberone` canonical SHA-256 event hash.
 * Mirrors `StreamStore.computeEventHash()` in `@shadow-software-platform/numberone`.
 */
export function computeNumberOneEventHash(event: Omit<NumberOneStreamEvent, 'hash'>): string {
  return hashObject({
    schemaVersion: event.schemaVersion,
    id: event.id,
    seq: event.seq,
    timestamp: event.timestamp,
    type: event.type,
    actor: event.actor,
    harness: event.harness,
    sessionId: event.sessionId,
    causationId: event.causationId ?? null,
    correlationId: event.correlationId ?? null,
    summary: event.summary,
    tags: event.tags,
    affectedPaths: event.affectedPaths,
    payload: event.payload,
    blobs: event.blobs,
    prevHash: event.prevHash
  });
}

function isFullNumberOneEvent(
  item: NumberOneStreamEvent | z.infer<typeof LightweightStreamEventInputSchema>
): item is NumberOneStreamEvent {
  return 'schemaVersion' in item && item.schemaVersion === 1 && 'hash' in item && 'prevHash' in item;
}

export function planRegisterPrincipal(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  rawInput: unknown
): { events: AppendBridgeEventInput[]; principalId: string } {
  const input = RegisterPrincipalInputSchema.parse(rawInput);
  const normalizedEmail = input.email ? input.email.trim().toLowerCase() : undefined;
  const principalId =
    input.principalId ??
    `user:${(normalizedEmail ?? '').replace(/[^a-zA-Z0-9:._@+-]/g, '_').slice(0, 123)}`;
  PrincipalIdSchema.parse(principalId);

  if (!actor.isSystemAdmin && principalId !== actor.principalId) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Only a System Admin may register another principal.'
    );
  }
  if (input.isAdmin !== undefined && !actor.isSystemAdmin) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Only a System Admin may grant or modify administrator privileges.'
    );
  }
  if (normalizedEmail) {
    const emailOwner = projection.findActivePrincipalByEmail(normalizedEmail);
    if (emailOwner && emailOwner.principalId !== principalId) {
      throw new BridgeError(
        409,
        'PRINCIPAL_EMAIL_EXISTS',
        `Email "${normalizedEmail}" is already assigned to user "${emailOwner.principalId}".`
      );
    }
  }

  return {
    principalId,
    events: [
      {
        type: 'principal.registered',
        actorId: actor.principalId,
        payload: {
          principalId,
          displayName: input.displayName.trim(),
          kind: input.kind,
          ...(normalizedEmail ? { email: normalizedEmail } : {}),
          ...(input.isAdmin !== undefined ? { isAdmin: input.isAdmin } : {})
        }
      }
    ]
  };
}

export function planUpdatePrincipal(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  principalId: string,
  rawInput: unknown
): AppendBridgeEventInput[] {
  const existing = projection.principals[principalId];
  if (!existing || existing.status === 'deleted') {
    throw new BridgeError(404, 'PRINCIPAL_NOT_FOUND', `User "${principalId}" not found.`);
  }
  if (!actor.isSystemAdmin && principalId !== actor.principalId) {
    throw new BridgeError(403, 'FORBIDDEN', 'Only a System Admin may update another user.');
  }

  const input = UpdatePrincipalInputSchema.parse(rawInput);
  if (!actor.isSystemAdmin && (input.isAdmin !== undefined || input.email !== undefined || input.kind !== undefined)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Only a System Admin may update user email, kind, or administrator status.'
    );
  }
  if (principalId === 'system:admin' && input.isAdmin === false) {
    throw new BridgeError(409, 'CANNOT_DEMOTE_SYSTEM_ADMIN', 'Cannot remove admin privileges from system:admin.');
  }

  const normalizedEmail =
    input.email === undefined
      ? undefined
      : input.email === null || input.email === ''
        ? null
        : input.email.trim().toLowerCase();

  if (typeof normalizedEmail === 'string' && normalizedEmail.length > 0) {
    const emailOwner = projection.findActivePrincipalByEmail(normalizedEmail);
    if (emailOwner && emailOwner.principalId !== principalId) {
      throw new BridgeError(
        409,
        'PRINCIPAL_EMAIL_EXISTS',
        `Email "${normalizedEmail}" is already assigned to user "${emailOwner.principalId}".`
      );
    }
  }

  return [
    {
      type: 'principal.updated',
      actorId: actor.principalId,
      payload: {
        principalId,
        ...(input.displayName !== undefined ? { displayName: input.displayName.trim() } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(normalizedEmail !== undefined ? { email: normalizedEmail } : {}),
        ...(input.isAdmin !== undefined ? { isAdmin: input.isAdmin } : {})
      }
    }
  ];
}

export function planDeletePrincipal(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  principalId: string
): AppendBridgeEventInput[] {
  if (!actor.isSystemAdmin) {
    throw new BridgeError(403, 'FORBIDDEN', 'Only a System Admin may delete users.');
  }
  if (principalId === 'system:admin') {
    throw new BridgeError(409, 'CANNOT_DELETE_SYSTEM_PRINCIPAL', 'Cannot delete built-in system:admin.');
  }
  if (principalId === actor.principalId) {
    throw new BridgeError(409, 'CANNOT_DELETE_SELF', 'Cannot delete your own currently signed-in account.');
  }
  const existing = projection.principals[principalId];
  if (!existing || existing.status === 'deleted') {
    throw new BridgeError(404, 'PRINCIPAL_NOT_FOUND', `User "${principalId}" not found.`);
  }

  const events: AppendBridgeEventInput[] = [];
  // Atomically revoke all active API tokens belonging to the deleted user
  for (const tok of Object.values(projection.tokens)) {
    if (tok.principalId === principalId && tok.active) {
      events.push({
        type: 'principal.token.revoked',
        actorId: actor.principalId,
        payload: {
          tokenId: tok.tokenId,
          principalId
        }
      });
    }
  }
  // Atomically revoke all active Device Security Keys belonging to the deleted user
  for (const dk of Object.values(projection.deviceKeys)) {
    if (dk.principalId === principalId && dk.active) {
      events.push({
        type: 'device.key.revoked',
        actorId: actor.principalId,
        payload: {
          keyId: dk.keyId,
          principalId
        }
      });
    }
  }
  events.push({
    type: 'principal.deleted',
    actorId: actor.principalId,
    payload: { principalId }
  });
  return events;
}

export function planUpdatePrincipalHash(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  principalId: string,
  passwordHash: string
): AppendBridgeEventInput[] {
  const existing = projection.principals[principalId];
  if (!existing || existing.status === 'deleted') {
    throw new BridgeError(404, 'PRINCIPAL_NOT_FOUND', `User "${principalId}" not found.`);
  }
  if (!actor.isSystemAdmin && principalId !== actor.principalId) {
    throw new BridgeError(403, 'FORBIDDEN', 'Only a System Admin may change another user password.');
  }
  if (!isPasswordHash(passwordHash)) {
    throw new BridgeError(400, 'INVALID_PASSWORD_HASH', 'Invalid password hash format.');
  }
  return [
    {
      type: 'principal.password.set',
      actorId: actor.principalId,
      payload: {
        principalId,
        passwordHash
      }
    }
  ];
}

export function planRegisterDeviceKey(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  rawInput: unknown
): { events: AppendBridgeEventInput[]; keyId: string; rawDeviceKey?: string } {
  const input = RegisterDeviceKeyInputSchema.parse(rawInput);
  const principalId = input.principalId ?? actor.principalId;

  if (!actor.isSystemAdmin && principalId !== actor.principalId) {
    throw new BridgeError(403, 'FORBIDDEN', 'Cannot register a device security key for another user.');
  }
  const target = projection.principals[principalId];
  if (target?.status === 'deleted') {
    throw new BridgeError(404, 'PRINCIPAL_NOT_FOUND', `User "${principalId}" not found.`);
  }

  const keyId = `dkey_${generateUlid()}`;
  const deviceName = input.deviceName.trim();
  const events: AppendBridgeEventInput[] = [];

  if (!target) {
    events.push({
      type: 'principal.registered',
      actorId: actor.principalId,
      payload: {
        principalId,
        displayName: actor.displayName || principalId,
        kind: principalId.startsWith('svc:') ? 'service' : 'human',
        ...(actor.email ? { email: actor.email } : {}),
        ...(actor.isSystemAdmin ? { isAdmin: true } : {})
      }
    });
  }

  if (input.keyType === 'ecdsa_p256') {
    const spkiRaw = (input.publicKeySpki ?? '').trim();
    if (!spkiRaw) {
      throw new BridgeError(400, 'MISSING_PUBLIC_KEY', 'ECDSA P-256 device key requires publicKeySpki.');
    }
    try {
      const der = Buffer.from(spkiRaw, 'base64');
      const pub = createPublicKey({ key: der, format: 'der', type: 'spki' });
      if (pub.asymmetricKeyType !== 'ec' || pub.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
        throw new Error('Curve mismatch');
      }
    } catch {
      throw new BridgeError(400, 'INVALID_PUBLIC_KEY', 'Device public key must be a valid ECDSA P-256 SPKI key.');
    }

    events.push({
      type: 'device.key.registered',
      actorId: actor.principalId,
      payload: {
        keyId,
        principalId,
        deviceName,
        keyType: 'ecdsa_p256',
        publicKeySpki: spkiRaw,
        prefix: `ecdsa:${keyId.slice(5, 13)}`
      }
    });
    return { events, keyId };
  }

  // Portable / fallback 256-bit high-entropy key (stored strictly as SHA-256 digest)
  const generatedValue = `n1b_dkey_${randomBytes(32).toString('base64url')}`;
  const keyHash = sha256Hex(generatedValue);
  const prefix = generatedValue.slice(0, 15);
  events.push({
    type: 'device.key.registered',
    actorId: actor.principalId,
    payload: {
      keyId,
      principalId,
      deviceName,
      keyType: 'secret_key',
      keyHash,
      prefix
    }
  });
  return { events, keyId, rawDeviceKey: generatedValue };
}

export function planRevokeDeviceKey(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  keyId: string
): AppendBridgeEventInput[] {
  const existing = projection.deviceKeys[keyId];
  if (!existing || !existing.active) {
    throw new BridgeError(404, 'DEVICE_KEY_NOT_FOUND', `Device key "${keyId}" not found.`);
  }
  if (!actor.isSystemAdmin && existing.principalId !== actor.principalId) {
    throw new BridgeError(403, 'FORBIDDEN', 'Only the key owner or a System Admin may revoke this device key.');
  }
  return [
    {
      type: 'device.key.revoked',
      actorId: actor.principalId,
      payload: {
        keyId,
        principalId: existing.principalId
      }
    }
  ];
}

export function planPrincipalGrant(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  rawInput: unknown
): { events: AppendBridgeEventInput[]; tokenId: string; rawToken: string; prefix: string } {
  const input = IssueTokenInputSchema.parse(rawInput);
  if (!actor.isSystemAdmin && input.principalId !== actor.principalId) {
    throw new BridgeError(403, 'FORBIDDEN', 'Cannot issue API tokens for another principal.');
  }
  if (!projection.principals[input.principalId] && !actor.isSystemAdmin) {
    throw new BridgeError(404, 'PRINCIPAL_NOT_FOUND', `Principal "${input.principalId}" not found.`);
  }

  const tokenId = `tok_${generateUlid()}`;
  const entropy = randomBytes(24).toString('base64url');
  const issuedValue = `n1b_${entropy}`;
  const prefix = issuedValue.slice(0, 12);
  const digest = sha256Hex(issuedValue);

  const events: AppendBridgeEventInput[] = [];
  if (!projection.principals[input.principalId]) {
    events.push({
      type: 'principal.registered',
      actorId: actor.principalId,
      payload: {
        principalId: input.principalId,
        displayName: input.principalId,
        kind: input.principalId.startsWith('svc:') ? 'service' : 'human'
      }
    });
  }
  events.push({
    type: 'principal.token.issued',
    actorId: actor.principalId,
    payload: {
      tokenId,
      principalId: input.principalId,
      label: input.label,
      tokenHash: digest,
      prefix,
      scopes: input.scopes
    }
  });

  return { events, tokenId, rawToken: issuedValue, prefix };
}

export function planPrincipalGrantRevocation(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  grantId: string
): { events: AppendBridgeEventInput[] } {
  const existing = projection.tokens[grantId];
  if (!existing || !existing.active) {
    throw new BridgeError(404, 'TOKEN_NOT_FOUND', `API token "${grantId}" not found.`);
  }
  if (!actor.isSystemAdmin && existing.principalId !== actor.principalId) {
    throw new BridgeError(403, 'FORBIDDEN', 'Only the token owner or a System Admin may revoke this API token.');
  }
  return {
    events: [
      {
        type: 'principal.token.revoked',
        actorId: actor.principalId,
        payload: {
          tokenId: existing.tokenId,
          principalId: existing.principalId
        }
      }
    ]
  };
}

export function planCreateTenant(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  rawInput: unknown
): { events: AppendBridgeEventInput[]; tenantId: string; archivedGroupId: string } {
  const input = CreateTenantInputSchema.parse(rawInput);
  const ownerId = input.ownerId ?? actor.principalId;

  if (!actor.isSystemAdmin && ownerId !== actor.principalId) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Only a System Admin may assign a different initial Tenant Owner.'
    );
  }

  const inputSlugKey = canonicalizeBridgeSlug(input.slug);
  const inputNameKey = normalizeEntityNameKey(input.name);
  for (const existing of Object.values(projection.tenants)) {
    if (existing.status !== 'active') continue;
    if (existing.slug === input.slug || canonicalizeBridgeSlug(existing.slug) === inputSlugKey) {
      throw new BridgeError(
        409,
        'TENANT_SLUG_EXISTS',
        `Tenant slug "${input.slug}" conflicts with existing active tenant "${existing.slug}".`
      );
    }
    if (normalizeEntityNameKey(existing.name) === inputNameKey) {
      throw new BridgeError(
        409,
        'TENANT_NAME_EXISTS',
        `Tenant name "${input.name.trim()}" already exists (slug "${existing.slug}").`
      );
    }
  }

  const tenantId = `ten_${generateUlid()}`;
  const archivedGroupId = `grp_${generateUlid()}`;
  return {
    tenantId,
    archivedGroupId,
    events: [
      {
        type: 'tenant.created',
        actorId: actor.principalId,
        tenantId,
        ownerId,
        payload: {
          tenantId,
          slug: input.slug,
          name: input.name.trim(),
          description: input.description,
          ownerId
        }
      },
      {
        type: 'group.created',
        actorId: actor.principalId,
        tenantId,
        groupId: archivedGroupId,
        ownerId,
        payload: {
          groupId: archivedGroupId,
          tenantId,
          slug: ARCHIVED_CATEGORY_SLUG,
          name: ARCHIVED_CATEGORY_NAME,
          description: 'Persistent category for hidden and unused streams',
          systemCategory: 'archived',
          ownerId
        }
      }
    ]
  };
}

export function planUpdateTenant(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  tenantId: string,
  rawInput: unknown
): AppendBridgeEventInput[] {
  const tenant = projection.tenants[tenantId];
  if (!tenant) throw new BridgeError(404, 'TENANT_NOT_FOUND', `Tenant "${tenantId}" not found.`);
  if (!canManageTenant(projection, actor, tenantId)) {
    throw new BridgeError(403, 'FORBIDDEN', 'Requires Tenant Owner authority.');
  }
  if (tenant.status !== 'active') {
    throw new BridgeError(409, 'TENANT_ARCHIVED', `Archived tenant "${tenantId}" cannot be updated.`);
  }
  const input = UpdateTenantInputSchema.parse(rawInput);
  if (input.name !== undefined) {
    const nextNameKey = normalizeEntityNameKey(input.name);
    for (const existing of Object.values(projection.tenants)) {
      if (
        existing.tenantId !== tenantId &&
        existing.status === 'active' &&
        normalizeEntityNameKey(existing.name) === nextNameKey
      ) {
        throw new BridgeError(
          409,
          'TENANT_NAME_EXISTS',
          `Tenant name "${input.name.trim()}" already exists (slug "${existing.slug}").`
        );
      }
    }
  }
  return [
    {
      type: 'tenant.updated',
      actorId: actor.principalId,
      tenantId,
      ownerId: tenant.ownerId,
      payload: {
        tenantId,
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description } : {})
      }
    }
  ];
}

export function planArchiveTenant(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  tenantId: string
): AppendBridgeEventInput[] {
  const tenant = projection.tenants[tenantId];
  if (!tenant) throw new BridgeError(404, 'TENANT_NOT_FOUND', `Tenant "${tenantId}" not found.`);
  if (!canManageTenant(projection, actor, tenantId)) {
    throw new BridgeError(403, 'FORBIDDEN', 'Requires Tenant Owner authority.');
  }
  if (tenant.status === 'archived') {
    throw new BridgeError(409, 'ALREADY_ARCHIVED', `Tenant "${tenantId}" is already archived.`);
  }

  const events: AppendBridgeEventInput[] = [];
  // Atomically cascade-archive all active repos and active groups under this tenant so no
  // orphaned ghost streams or categories ever resurface on the Dashboard.
  for (const repo of Object.values(projection.repos)) {
    if (repo.tenantId === tenantId && repo.status === 'active') {
      events.push({
        type: 'repo.archived',
        actorId: actor.principalId,
        tenantId,
        groupId: repo.groupId,
        repoId: repo.repoId,
        ownerId: repo.ownerId,
        payload: { repoId: repo.repoId, cascadedFromTenantId: tenantId }
      });
    }
  }
  for (const group of Object.values(projection.groups)) {
    if (group.tenantId === tenantId && group.status === 'active') {
      events.push({
        type: 'group.archived',
        actorId: actor.principalId,
        tenantId,
        groupId: group.groupId,
        payload: { groupId: group.groupId, cascadedFromTenantId: tenantId }
      });
    }
  }
  events.push({
    type: 'tenant.archived',
    actorId: actor.principalId,
    tenantId,
    ownerId: tenant.ownerId,
    payload: { tenantId }
  });
  return events;
}

export interface PlannedMergeTenantResult {
  events: AppendBridgeEventInput[];
  sourceTenantId: string;
  targetTenantId: string;
  groupsMerged: number;
  groupsCreated: number;
  reposMerged: number;
  reposMigrated: number;
  mergedEventsCount: number;
  duplicateEventsSkipped: number;
}

function makeUniqueSlug(baseSlug: string, usedCanonicalSlugs: Set<string>, suffixHint: string): string {
  const cleanBase = baseSlug.toLowerCase().slice(0, 64);
  if (!usedCanonicalSlugs.has(canonicalizeBridgeSlug(cleanBase))) {
    return cleanBase;
  }
  const cleanHint = canonicalizeBridgeSlug(suffixHint).slice(0, 12) || 'dup';
  for (let i = 1; i <= 99; i += 1) {
    const suffix = i === 1 ? `-${cleanHint}` : `-${cleanHint}-${i}`;
    const candidate = `${cleanBase.slice(0, Math.max(2, 64 - suffix.length))}${suffix}`;
    if (!usedCanonicalSlugs.has(canonicalizeBridgeSlug(candidate))) {
      return candidate;
    }
  }
  return `${cleanBase.slice(0, 48)}-${generateUlid().slice(-8).toLowerCase()}`;
}

export function planMergeTenant(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  sourceTenantId: string,
  rawInput: unknown,
  sourceStreamEventsByRepo: Map<string, BridgeEvent[]>
): PlannedMergeTenantResult {
  const source = projection.tenants[sourceTenantId];
  if (!source) {
    throw new BridgeError(404, 'TENANT_NOT_FOUND', `Tenant "${sourceTenantId}" not found.`);
  }
  if (!canManageTenant(projection, actor, sourceTenantId)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Tenant Owner authority on the source tenant to merge it.'
    );
  }
  if (source.status !== 'active') {
    if (source.mergedIntoTenantId) {
      throw new BridgeError(
        409,
        'TENANT_MERGED',
        `Tenant "${sourceTenantId}" has already been merged into "${source.mergedIntoTenantId}".`
      );
    }
    throw new BridgeError(409, 'TENANT_ARCHIVED', `Archived tenant "${sourceTenantId}" cannot be merged.`);
  }

  const input = MergeTenantInputSchema.parse(rawInput);
  if (input.targetTenantId === sourceTenantId) {
    throw new BridgeError(409, 'SELF_MERGE_DENIED', 'Cannot merge a tenant into itself.');
  }

  const target = projection.tenants[input.targetTenantId];
  if (!target) {
    throw new BridgeError(404, 'TENANT_NOT_FOUND', `Target tenant "${input.targetTenantId}" not found.`);
  }
  if (!canManageTenant(projection, actor, target.tenantId)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Tenant Owner authority on the target tenant to merge into it.'
    );
  }
  if (target.status !== 'active') {
    throw new BridgeError(
      409,
      'TENANT_ARCHIVED',
      `Target tenant "${target.tenantId}" is archived and cannot receive merged streams.`
    );
  }

  const events: AppendBridgeEventInput[] = [];
  let groupsMerged = 0;
  let groupsCreated = 0;
  let reposMerged = 0;
  let reposMigrated = 0;
  let mergedEventsCount = 0;
  let duplicateEventsSkipped = 0;

  // 1. Track active target groups (including any created during this merge)
  const targetGroups: Array<{
    groupId: string;
    slug: string;
    name: string;
    systemCategory?: 'archived';
  }> = Object.values(projection.groups)
    .filter((g) => g.tenantId === target.tenantId && g.status === 'active')
    .map((g) => ({
      groupId: g.groupId,
      slug: g.slug,
      name: g.name,
      ...(isArchivedSystemGroup(g) ? { systemCategory: 'archived' as const } : {})
    }));
  const usedTargetGroupSlugs = new Set(targetGroups.map((g) => canonicalizeBridgeSlug(g.slug)));

  let targetArchivedGroup = targetGroups.find((g) => isArchivedSystemGroup(g));
  if (!targetArchivedGroup) {
    const archivedGroupId = `grp_${generateUlid()}`;
    events.push({
      type: 'group.created',
      actorId: actor.principalId,
      tenantId: target.tenantId,
      groupId: archivedGroupId,
      ownerId: target.ownerId,
      payload: {
        groupId: archivedGroupId,
        tenantId: target.tenantId,
        slug: ARCHIVED_CATEGORY_SLUG,
        name: ARCHIVED_CATEGORY_NAME,
        description: 'Persistent category for hidden and unused streams',
        systemCategory: 'archived',
        ownerId: target.ownerId
      }
    });
    targetArchivedGroup = {
      groupId: archivedGroupId,
      slug: ARCHIVED_CATEGORY_SLUG,
      name: ARCHIVED_CATEGORY_NAME,
      systemCategory: 'archived'
    };
    targetGroups.push(targetArchivedGroup);
    usedTargetGroupSlugs.add(canonicalizeBridgeSlug(ARCHIVED_CATEGORY_SLUG));
  }

  const sourceGroups = Object.values(projection.groups)
    .filter((g) => g.tenantId === source.tenantId && g.status === 'active')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.groupId.localeCompare(b.groupId));
  const groupIdMap = new Map<string, string>();

  for (const sg of sourceGroups) {
    if (isArchivedSystemGroup(sg)) {
      groupIdMap.set(sg.groupId, targetArchivedGroup.groupId);
      groupsMerged += 1;
      continue;
    }

    const sgSlugKey = canonicalizeBridgeSlug(sg.slug);
    const sgNameKey = normalizeEntityNameKey(sg.name);
    const matched = targetGroups.find(
      (tg) =>
        !isArchivedSystemGroup(tg) &&
        (canonicalizeBridgeSlug(tg.slug) === sgSlugKey || normalizeEntityNameKey(tg.name) === sgNameKey)
    );

    if (matched) {
      groupIdMap.set(sg.groupId, matched.groupId);
      groupsMerged += 1;
      continue;
    }

    const newGroupId = `grp_${generateUlid()}`;
    const newSlug = makeUniqueSlug(sg.slug, usedTargetGroupSlugs, source.slug);
    usedTargetGroupSlugs.add(canonicalizeBridgeSlug(newSlug));
    const groupOwnerId =
      Object.entries(sg.members).find(([, role]) => role === 'group_owner')?.[0] ?? target.ownerId;

    events.push({
      type: 'group.created',
      actorId: actor.principalId,
      tenantId: target.tenantId,
      groupId: newGroupId,
      ownerId: groupOwnerId,
      payload: {
        groupId: newGroupId,
        tenantId: target.tenantId,
        slug: newSlug,
        name: sg.name,
        description: sg.description,
        ownerId: groupOwnerId
      }
    });
    for (const [principalId, role] of Object.entries(sg.members)) {
      if (principalId === groupOwnerId) continue;
      events.push({
        type: 'group.role.granted',
        actorId: actor.principalId,
        tenantId: target.tenantId,
        groupId: newGroupId,
        payload: { groupId: newGroupId, principalId, role }
      });
    }
    targetGroups.push({ groupId: newGroupId, slug: newSlug, name: sg.name });
    groupIdMap.set(sg.groupId, newGroupId);
    groupsCreated += 1;
  }

  // 2. Merge or migrate every active repo stream from sourceTenant into targetTenant
  const targetRepos: Array<{
    repoId: string;
    groupId: string;
    slug: string;
    name: string;
    ownerId: string;
    workspaceId?: string;
    remoteUrl?: string;
    tags: string[];
  }> = Object.values(projection.repos)
    .filter((r) => r.tenantId === target.tenantId && r.status === 'active')
    .map((r) => ({
      repoId: r.repoId,
      groupId: r.groupId,
      slug: r.slug,
      name: r.name,
      ownerId: r.ownerId,
      workspaceId: r.workspaceId,
      remoteUrl: r.remoteUrl,
      tags: [...r.tags]
    }));

  const seenEventsByTargetRepo = new Map<string, Set<string>>();
  const getSeenSet = (repoId: string): Set<string> => {
    let set = seenEventsByTargetRepo.get(repoId);
    if (!set) {
      set = new Set<string>();
      seenEventsByTargetRepo.set(repoId, set);
    }
    return set;
  };

  const sourceRepos = Object.values(projection.repos)
    .filter((r) => r.tenantId === source.tenantId && r.status === 'active')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.repoId.localeCompare(b.repoId));

  for (const sr of sourceRepos) {
    const mappedGroupId = groupIdMap.get(sr.groupId) ?? targetArchivedGroup.groupId;
    const srRemoteKey = normalizeRemoteUrlKey(sr.remoteUrl);
    const srSlugKey = canonicalizeBridgeSlug(sr.slug);
    const srNameKey = normalizeEntityNameKey(sr.name);

    const hasConflictingIdentity = (tr: { workspaceId?: string; remoteUrl?: string }): boolean => {
      if (sr.workspaceId && tr.workspaceId && sr.workspaceId !== tr.workspaceId) return true;
      const trRemote = normalizeRemoteUrlKey(tr.remoteUrl);
      if (srRemoteKey && trRemote && srRemoteKey !== trRemote) return true;
      return false;
    };

    const existingTargetRepo =
      (sr.workspaceId ? targetRepos.find((tr) => tr.workspaceId === sr.workspaceId) : undefined) ??
      (srRemoteKey
        ? targetRepos.find((tr) => normalizeRemoteUrlKey(tr.remoteUrl) === srRemoteKey)
        : undefined) ??
      targetRepos.find(
        (tr) =>
          tr.groupId === mappedGroupId &&
          !hasConflictingIdentity(tr) &&
          (canonicalizeBridgeSlug(tr.slug) === srSlugKey || normalizeEntityNameKey(tr.name) === srNameKey)
      ) ??
      targetRepos.find(
        (tr) => !hasConflictingIdentity(tr) && canonicalizeBridgeSlug(tr.slug) === srSlugKey
      );

    const sourceEvents = sourceStreamEventsByRepo.get(sr.repoId) ?? [];

    if (existingTargetRepo) {
      const seenSet = getSeenSet(existingTargetRepo.repoId);
      let repoCopied = 0;
      let repoSkipped = 0;

      for (const ev of sourceEvents) {
        if (ev.type !== 'stream.event.ingested' || ev.repoId !== sr.repoId) continue;
        const rawSourceEventId =
          typeof ev.payload.sourceEventId === 'string' && ev.payload.sourceEventId
            ? ev.payload.sourceEventId
            : ev.id;
        if (
          projection.hasIngestedSourceEvent(existingTargetRepo.repoId, rawSourceEventId) ||
          seenSet.has(rawSourceEventId)
        ) {
          repoSkipped += 1;
          continue;
        }
        seenSet.add(rawSourceEventId);
        repoCopied += 1;
        events.push({
          type: 'stream.event.ingested',
          actorId: actor.principalId,
          tenantId: target.tenantId,
          groupId: existingTargetRepo.groupId,
          repoId: existingTargetRepo.repoId,
          ownerId: existingTargetRepo.ownerId,
          ...(ev.correlationId ? { correlationId: ev.correlationId } : {}),
          ...(ev.causationId ? { causationId: ev.causationId } : {}),
          timestamp: ev.timestamp,
          payload: {
            ...ev.payload,
            repoId: existingTargetRepo.repoId,
            sourceEventId: rawSourceEventId,
            mergedFromRepoId: sr.repoId
          }
        });
      }

      const mergedTags = Array.from(new Set([...existingTargetRepo.tags, ...sr.tags])).sort().slice(0, 24);
      const inheritedWorkspaceId = !existingTargetRepo.workspaceId && sr.workspaceId ? sr.workspaceId : undefined;
      const inheritedRemoteUrl = !existingTargetRepo.remoteUrl && sr.remoteUrl ? sr.remoteUrl : undefined;

      events.push({
        type: 'repo.merged',
        actorId: actor.principalId,
        tenantId: target.tenantId,
        groupId: existingTargetRepo.groupId,
        repoId: existingTargetRepo.repoId,
        ownerId: existingTargetRepo.ownerId,
        payload: {
          sourceRepoId: sr.repoId,
          sourceSlug: sr.slug,
          sourceName: sr.name,
          sourceGroupId: sr.groupId,
          targetRepoId: existingTargetRepo.repoId,
          targetGroupId: existingTargetRepo.groupId,
          mergedEventsCount: repoCopied,
          duplicateEventsSkipped: repoSkipped,
          mergedTags,
          ...(inheritedWorkspaceId ? { inheritedWorkspaceId } : {}),
          ...(inheritedRemoteUrl ? { inheritedRemoteUrl } : {})
        }
      });

      existingTargetRepo.tags = mergedTags;
      if (inheritedWorkspaceId) existingTargetRepo.workspaceId = inheritedWorkspaceId;
      if (inheritedRemoteUrl) existingTargetRepo.remoteUrl = inheritedRemoteUrl;
      mergedEventsCount += repoCopied;
      duplicateEventsSkipped += repoSkipped;
      reposMerged += 1;
    } else {
      const usedSlugsInGroup = new Set(
        targetRepos
          .filter((tr) => tr.groupId === mappedGroupId)
          .map((tr) => canonicalizeBridgeSlug(tr.slug))
      );
      const usedNamesInGroup = new Set(
        targetRepos
          .filter((tr) => tr.groupId === mappedGroupId)
          .map((tr) => normalizeEntityNameKey(tr.name))
      );
      const newSlug = makeUniqueSlug(sr.slug, usedSlugsInGroup, source.slug);
      let newName = sr.name;
      if (usedNamesInGroup.has(normalizeEntityNameKey(newName))) {
        newName = `${sr.name} (${source.slug})`.slice(0, 120);
      }
      const newRepoId = `rep_${generateUlid()}`;
      const seenSet = getSeenSet(newRepoId);

      events.push({
        type: 'repo.registered',
        actorId: actor.principalId,
        tenantId: target.tenantId,
        groupId: mappedGroupId,
        repoId: newRepoId,
        ownerId: sr.ownerId,
        payload: {
          repoId: newRepoId,
          tenantId: target.tenantId,
          groupId: mappedGroupId,
          ownerId: sr.ownerId,
          slug: newSlug,
          name: newName,
          description: sr.description,
          remoteUrl: sr.remoteUrl,
          workspaceId: sr.workspaceId,
          defaultBranch: sr.defaultBranch,
          tags: Array.from(new Set(sr.tags)).sort().slice(0, 24)
        }
      });

      for (const [principalId, role] of Object.entries(sr.members)) {
        if (principalId === sr.ownerId) continue;
        events.push({
          type: 'repo.role.granted',
          actorId: actor.principalId,
          tenantId: target.tenantId,
          groupId: mappedGroupId,
          repoId: newRepoId,
          ownerId: sr.ownerId,
          payload: { repoId: newRepoId, principalId, role }
        });
      }

      let repoCopied = 0;
      let repoSkipped = 0;
      for (const ev of sourceEvents) {
        if (ev.type !== 'stream.event.ingested' || ev.repoId !== sr.repoId) continue;
        const rawSourceEventId =
          typeof ev.payload.sourceEventId === 'string' && ev.payload.sourceEventId
            ? ev.payload.sourceEventId
            : ev.id;
        if (seenSet.has(rawSourceEventId)) {
          repoSkipped += 1;
          continue;
        }
        seenSet.add(rawSourceEventId);
        repoCopied += 1;
        events.push({
          type: 'stream.event.ingested',
          actorId: actor.principalId,
          tenantId: target.tenantId,
          groupId: mappedGroupId,
          repoId: newRepoId,
          ownerId: sr.ownerId,
          ...(ev.correlationId ? { correlationId: ev.correlationId } : {}),
          ...(ev.causationId ? { causationId: ev.causationId } : {}),
          timestamp: ev.timestamp,
          payload: {
            ...ev.payload,
            repoId: newRepoId,
            sourceEventId: rawSourceEventId,
            mergedFromRepoId: sr.repoId
          }
        });
      }

      events.push({
        type: 'repo.merged',
        actorId: actor.principalId,
        tenantId: target.tenantId,
        groupId: mappedGroupId,
        repoId: newRepoId,
        ownerId: sr.ownerId,
        payload: {
          sourceRepoId: sr.repoId,
          sourceSlug: sr.slug,
          sourceName: sr.name,
          sourceGroupId: sr.groupId,
          targetRepoId: newRepoId,
          targetGroupId: mappedGroupId,
          mergedEventsCount: repoCopied,
          duplicateEventsSkipped: repoSkipped,
          mergedTags: Array.from(new Set(sr.tags)).sort().slice(0, 24)
        }
      });

      targetRepos.push({
        repoId: newRepoId,
        groupId: mappedGroupId,
        slug: newSlug,
        name: newName,
        ownerId: sr.ownerId,
        workspaceId: sr.workspaceId,
        remoteUrl: sr.remoteUrl,
        tags: [...sr.tags]
      });
      mergedEventsCount += repoCopied;
      duplicateEventsSkipped += repoSkipped;
      reposMigrated += 1;
    }
  }

  // 3. Archive all active groups in sourceTenant and merge tenant members onto targetTenant
  for (const sg of sourceGroups) {
    events.push({
      type: 'group.archived',
      actorId: actor.principalId,
      tenantId: source.tenantId,
      groupId: sg.groupId,
      payload: { groupId: sg.groupId, mergedIntoTenantId: target.tenantId }
    });
  }

  for (const [principalId, role] of Object.entries(source.members)) {
    if (principalId === target.ownerId || target.members[principalId]) continue;
    events.push({
      type: 'tenant.role.granted',
      actorId: actor.principalId,
      tenantId: target.tenantId,
      ownerId: target.ownerId,
      payload: { tenantId: target.tenantId, principalId, role }
    });
  }

  events.push({
    type: 'tenant.merged',
    actorId: actor.principalId,
    tenantId: target.tenantId,
    ownerId: target.ownerId,
    payload: {
      sourceTenantId: source.tenantId,
      sourceSlug: source.slug,
      sourceName: source.name,
      targetTenantId: target.tenantId,
      targetSlug: target.slug,
      targetName: target.name,
      groupsMerged,
      groupsCreated,
      reposMerged,
      reposMigrated,
      mergedEventsCount,
      duplicateEventsSkipped
    }
  });

  return {
    events,
    sourceTenantId: source.tenantId,
    targetTenantId: target.tenantId,
    groupsMerged,
    groupsCreated,
    reposMerged,
    reposMigrated,
    mergedEventsCount,
    duplicateEventsSkipped
  };
}

export function planGrantTenantRole(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  tenantId: string,
  principalId: string,
  role: TenantRole
): AppendBridgeEventInput[] {
  const tenant = projection.tenants[tenantId];
  if (!tenant) throw new BridgeError(404, 'TENANT_NOT_FOUND', `Tenant "${tenantId}" not found.`);
  if (!canManageTenant(projection, actor, tenantId)) {
    throw new BridgeError(403, 'FORBIDDEN', 'Requires Tenant Owner authority to manage tenant members.');
  }
  const parsed = GrantTenantRoleInputSchema.parse({ principalId, role });
  return [
    {
      type: 'tenant.role.granted',
      actorId: actor.principalId,
      tenantId,
      ownerId: tenant.ownerId,
      payload: {
        tenantId,
        principalId: parsed.principalId,
        role: parsed.role
      }
    }
  ];
}

export function planRevokeTenantRole(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  tenantId: string,
  principalId: string
): AppendBridgeEventInput[] {
  const tenant = projection.tenants[tenantId];
  if (!tenant) throw new BridgeError(404, 'TENANT_NOT_FOUND', `Tenant "${tenantId}" not found.`);
  if (!canManageTenant(projection, actor, tenantId)) {
    throw new BridgeError(403, 'FORBIDDEN', 'Requires Tenant Owner authority to revoke tenant members.');
  }
  if (tenant.ownerId === principalId) {
    throw new BridgeError(
      409,
      'CANNOT_REVOKE_PRIMARY_TENANT_OWNER',
      'Cannot revoke the primary Tenant Owner.'
    );
  }
  return [
    {
      type: 'tenant.role.revoked',
      actorId: actor.principalId,
      tenantId,
      ownerId: tenant.ownerId,
      payload: { tenantId, principalId }
    }
  ];
}

export function planCreateGroup(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  tenantId: string,
  rawInput: unknown
): { events: AppendBridgeEventInput[]; groupId: string } {
  const tenant = projection.tenants[tenantId];
  if (!tenant) throw new BridgeError(404, 'TENANT_NOT_FOUND', `Tenant "${tenantId}" not found.`);
  if (!canCreateGroupInTenant(projection, actor, tenantId)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Only a Tenant Owner may create groups inside this tenant.'
    );
  }

  const input = CreateGroupInputSchema.parse(rawInput);
  const inputSlugKey = canonicalizeBridgeSlug(input.slug);
  const inputNameKey = normalizeEntityNameKey(input.name);
  for (const existing of Object.values(projection.groups)) {
    if (existing.tenantId !== tenantId || existing.status !== 'active') continue;
    if (existing.slug === input.slug || canonicalizeBridgeSlug(existing.slug) === inputSlugKey) {
      throw new BridgeError(
        409,
        'GROUP_SLUG_EXISTS',
        `Group slug "${input.slug}" conflicts with existing category "${existing.slug}" in tenant "${tenant.slug}".`
      );
    }
    if (normalizeEntityNameKey(existing.name) === inputNameKey) {
      throw new BridgeError(
        409,
        'GROUP_NAME_EXISTS',
        `Category name "${input.name.trim()}" already exists in tenant "${tenant.slug}".`
      );
    }
  }

  const groupId = `grp_${generateUlid()}`;
  const groupOwnerId = input.ownerId ?? actor.principalId;
  return {
    groupId,
    events: [
      {
        type: 'group.created',
        actorId: actor.principalId,
        tenantId,
        groupId,
        ownerId: groupOwnerId,
        payload: {
          groupId,
          tenantId,
          slug: input.slug,
          name: input.name.trim(),
          description: input.description,
          ownerId: groupOwnerId
        }
      }
    ]
  };
}

export function planUpdateGroup(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  groupId: string,
  rawInput: unknown
): AppendBridgeEventInput[] {
  const group = projection.groups[groupId];
  if (!group) throw new BridgeError(404, 'GROUP_NOT_FOUND', `Group "${groupId}" not found.`);
  if (!canManageGroup(projection, actor, groupId)) {
    throw new BridgeError(403, 'FORBIDDEN', 'Requires Group Owner or Tenant Owner authority.');
  }
  if (group.status !== 'active') {
    throw new BridgeError(409, 'GROUP_ARCHIVED', `Archived category "${groupId}" cannot be updated.`);
  }
  const input = UpdateGroupInputSchema.parse(rawInput);
  if (isArchivedSystemGroup(group) && input.name !== undefined && input.name.trim() !== ARCHIVED_CATEGORY_NAME) {
    throw new BridgeError(
      409,
      'SYSTEM_CATEGORY_PROTECTED',
      'The persistent "Archived" category cannot be renamed.'
    );
  }
  if (input.name !== undefined) {
    const nextNameKey = normalizeEntityNameKey(input.name);
    for (const existing of Object.values(projection.groups)) {
      if (
        existing.groupId !== groupId &&
        existing.tenantId === group.tenantId &&
        existing.status === 'active' &&
        normalizeEntityNameKey(existing.name) === nextNameKey
      ) {
        throw new BridgeError(
          409,
          'GROUP_NAME_EXISTS',
          `Category name "${input.name.trim()}" already exists in this tenant.`
        );
      }
    }
  }
  return [
    {
      type: 'group.updated',
      actorId: actor.principalId,
      tenantId: group.tenantId,
      groupId,
      payload: {
        groupId,
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description } : {})
      }
    }
  ];
}

export function planArchiveGroup(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  groupId: string
): AppendBridgeEventInput[] {
  const group = projection.groups[groupId];
  if (!group) throw new BridgeError(404, 'GROUP_NOT_FOUND', `Group "${groupId}" not found.`);
  if (!canManageGroup(projection, actor, groupId)) {
    throw new BridgeError(403, 'FORBIDDEN', 'Requires Group Owner or Tenant Owner authority.');
  }
  if (isArchivedSystemGroup(group)) {
    throw new BridgeError(
      409,
      'SYSTEM_CATEGORY_PROTECTED',
      'The persistent "Archived" category cannot be deleted.'
    );
  }
  if (group.status === 'archived') {
    throw new BridgeError(409, 'ALREADY_ARCHIVED', `Group "${groupId}" is already archived.`);
  }
  const activeStreams = Object.values(projection.repos).filter(
    (r) => r.groupId === groupId && r.status === 'active'
  );
  if (activeStreams.length > 0) {
    throw new BridgeError(
      409,
      'GROUP_NOT_EMPTY',
      `Cannot archive category "${group.name}" while ${activeStreams.length} active stream(s) remain inside it. Move or archive streams first.`
    );
  }
  return [
    {
      type: 'group.archived',
      actorId: actor.principalId,
      tenantId: group.tenantId,
      groupId,
      payload: { groupId }
    }
  ];
}

export function planGrantGroupRole(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  groupId: string,
  principalId: string,
  role: GroupRole
): AppendBridgeEventInput[] {
  const group = projection.groups[groupId];
  if (!group) throw new BridgeError(404, 'GROUP_NOT_FOUND', `Group "${groupId}" not found.`);
  if (!canManageGroup(projection, actor, groupId)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Group Owner (or Tenant Owner) authority to assign group roles.'
    );
  }
  const parsed = GrantGroupRoleInputSchema.parse({ principalId, role });

  // Prevent demoting the sole remaining group_owner unless performed by Tenant Owner / System Admin
  const currentRole = group.members[parsed.principalId];
  if (currentRole === 'group_owner' && parsed.role !== 'group_owner') {
    const ownerCount = Object.values(group.members).filter((r) => r === 'group_owner').length;
    if (ownerCount <= 1 && !canManageTenant(projection, actor, group.tenantId)) {
      throw new BridgeError(
        409,
        'LAST_GROUP_OWNER',
        'Cannot demote the sole remaining Group Owner.'
      );
    }
  }

  return [
    {
      type: 'group.role.granted',
      actorId: actor.principalId,
      tenantId: group.tenantId,
      groupId,
      payload: {
        groupId,
        principalId: parsed.principalId,
        role: parsed.role
      }
    }
  ];
}

export function planRevokeGroupRole(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  groupId: string,
  principalId: string
): AppendBridgeEventInput[] {
  const group = projection.groups[groupId];
  if (!group) throw new BridgeError(404, 'GROUP_NOT_FOUND', `Group "${groupId}" not found.`);
  if (!canManageGroup(projection, actor, groupId)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Group Owner (or Tenant Owner) authority to revoke group roles.'
    );
  }
  const currentRole = group.members[principalId];
  if (currentRole === 'group_owner') {
    const ownerCount = Object.values(group.members).filter((r) => r === 'group_owner').length;
    if (ownerCount <= 1 && !canManageTenant(projection, actor, group.tenantId)) {
      throw new BridgeError(
        409,
        'LAST_GROUP_OWNER',
        'Cannot revoke the sole remaining Group Owner.'
      );
    }
  }
  return [
    {
      type: 'group.role.revoked',
      actorId: actor.principalId,
      tenantId: group.tenantId,
      groupId,
      payload: { groupId, principalId }
    }
  ];
}

export function planRegisterRepo(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  groupId: string,
  rawInput: unknown
): { events: AppendBridgeEventInput[]; repoId: string } {
  const group = projection.groups[groupId];
  if (!group) throw new BridgeError(404, 'GROUP_NOT_FOUND', `Group "${groupId}" not found.`);
  if (!canRegisterRepoInGroup(projection, actor, groupId)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Group Collaborator, Group Owner, or Tenant Owner authority to register a repository.'
    );
  }

  const input = RegisterRepoInputSchema.parse(rawInput);
  const ownerId = input.ownerId ?? actor.principalId;

  // Collaborators may register repos owned by themselves; assigning another owner requires Group/Tenant Owner
  if (ownerId !== actor.principalId && !canManageGroup(projection, actor, groupId)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Only a Group Owner or Tenant Owner may assign a different initial Repo Owner.'
    );
  }

  const inputSlugKey = canonicalizeBridgeSlug(input.slug);
  const inputNameKey = normalizeEntityNameKey(input.name);
  const inputRemoteKey = normalizeRemoteUrlKey(input.remoteUrl);

  for (const existing of Object.values(projection.repos)) {
    if (!isRepoEffectivelyActive(projection, existing.repoId)) continue;
    if (existing.groupId === groupId) {
      if (existing.slug === input.slug || canonicalizeBridgeSlug(existing.slug) === inputSlugKey) {
        throw new BridgeError(
          409,
          'REPO_SLUG_EXISTS',
          `Repo slug "${input.slug}" conflicts with existing stream "${existing.slug}" in group "${group.slug}".`
        );
      }
      if (normalizeEntityNameKey(existing.name) === inputNameKey) {
        throw new BridgeError(
          409,
          'REPO_NAME_EXISTS',
          `Repo name "${input.name.trim()}" already exists in group "${group.slug}".`
        );
      }
    }
    if (input.workspaceId && existing.workspaceId === input.workspaceId) {
      throw new BridgeError(
        409,
        'REPO_WORKSPACE_EXISTS',
        `Workspace "${input.workspaceId}" is already registered as stream "${existing.repoId}" in tenant "${existing.tenantId}".`
      );
    }
    if (inputRemoteKey && normalizeRemoteUrlKey(existing.remoteUrl) === inputRemoteKey) {
      throw new BridgeError(
        409,
        'REPO_REMOTE_EXISTS',
        `Remote repository "${input.remoteUrl}" is already registered as stream "${existing.repoId}".`
      );
    }
  }

  const repoId = `rep_${generateUlid()}`;
  return {
    repoId,
    events: [
      {
        type: 'repo.registered',
        actorId: actor.principalId,
        tenantId: group.tenantId,
        groupId,
        repoId,
        ownerId,
        payload: {
          repoId,
          tenantId: group.tenantId,
          groupId,
          ownerId,
          slug: input.slug,
          name: input.name.trim(),
          description: input.description,
          remoteUrl: input.remoteUrl,
          workspaceId: input.workspaceId,
          defaultBranch: input.defaultBranch,
          tags: Array.from(new Set(input.tags)).sort()
        }
      }
    ]
  };
}

export function planUpdateRepo(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  repoId: string,
  rawInput: unknown
): AppendBridgeEventInput[] {
  const repo = projection.repos[repoId];
  if (!repo) throw new BridgeError(404, 'REPO_NOT_FOUND', `Repository "${repoId}" not found.`);
  const auth = evaluateRepoAuthority(projection, actor, repoId);
  if (!auth.canManageRepo) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Repo Owner, Group Owner, or Tenant Owner authority.'
    );
  }
  if (repo.status !== 'active') {
    throw new BridgeError(409, 'REPO_ARCHIVED', `Archived repository "${repoId}" cannot be updated.`);
  }
  const input = UpdateRepoInputSchema.parse(rawInput);
  const nextNameKey = input.name !== undefined ? normalizeEntityNameKey(input.name) : '';
  const nextRemoteKey = input.remoteUrl !== undefined ? normalizeRemoteUrlKey(input.remoteUrl) : '';
  if (nextNameKey || nextRemoteKey) {
    for (const existing of Object.values(projection.repos)) {
      if (existing.repoId === repoId || !isRepoEffectivelyActive(projection, existing.repoId)) continue;
      if (nextNameKey && existing.groupId === repo.groupId && normalizeEntityNameKey(existing.name) === nextNameKey) {
        throw new BridgeError(
          409,
          'REPO_NAME_EXISTS',
          `Repo name "${input.name!.trim()}" already exists in this category.`
        );
      }
      if (nextRemoteKey && normalizeRemoteUrlKey(existing.remoteUrl) === nextRemoteKey) {
        throw new BridgeError(
          409,
          'REPO_REMOTE_EXISTS',
          `Remote repository "${input.remoteUrl}" is already registered as stream "${existing.repoId}".`
        );
      }
    }
  }
  return [
    {
      type: 'repo.updated',
      actorId: actor.principalId,
      tenantId: repo.tenantId,
      groupId: repo.groupId,
      repoId,
      ownerId: repo.ownerId,
      payload: {
        repoId,
        ...input,
        ...(input.name !== undefined ? { name: input.name.trim() } : {})
      }
    }
  ];
}

export function planMoveRepo(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  repoId: string,
  rawInput: unknown
): AppendBridgeEventInput[] {
  const repo = projection.repos[repoId];
  if (!repo) throw new BridgeError(404, 'REPO_NOT_FOUND', `Repository "${repoId}" not found.`);
  if (repo.status !== 'active') {
    throw new BridgeError(409, 'REPO_ARCHIVED', `Archived repository "${repoId}" cannot be moved.`);
  }
  const auth = evaluateRepoAuthority(projection, actor, repoId);
  if (!auth.canManageRepo) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Repo Owner, Group Owner, or Tenant Owner authority to move a repository.'
    );
  }
  const input = MoveRepoInputSchema.parse(rawInput);
  const targetGroup = projection.groups[input.targetGroupId];
  if (!targetGroup || targetGroup.status !== 'active') {
    throw new BridgeError(404, 'GROUP_NOT_FOUND', `Target category "${input.targetGroupId}" not found or archived.`);
  }
  if (targetGroup.tenantId !== repo.tenantId) {
    throw new BridgeError(
      409,
      'CROSS_TENANT_MOVE_DENIED',
      'Repositories can only be moved between categories within the same Tenant.'
    );
  }
  if (!isArchivedSystemGroup(targetGroup) && !canRegisterRepoInGroup(projection, actor, targetGroup.groupId)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Collaborator, Group Owner, or Tenant Owner authority in the target category.'
    );
  }
  if (repo.groupId === targetGroup.groupId) {
    return [];
  }
  const repoSlugKey = canonicalizeBridgeSlug(repo.slug);
  const repoNameKey = normalizeEntityNameKey(repo.name);
  for (const existing of Object.values(projection.repos)) {
    if (
      existing.repoId !== repoId &&
      existing.groupId === targetGroup.groupId &&
      isRepoEffectivelyActive(projection, existing.repoId)
    ) {
      if (existing.slug === repo.slug || canonicalizeBridgeSlug(existing.slug) === repoSlugKey) {
        throw new BridgeError(
          409,
          'REPO_SLUG_EXISTS',
          `Repo slug "${repo.slug}" already exists in category "${targetGroup.slug}".`
        );
      }
      if (normalizeEntityNameKey(existing.name) === repoNameKey) {
        throw new BridgeError(
          409,
          'REPO_NAME_EXISTS',
          `Repo name "${repo.name}" already exists in category "${targetGroup.slug}".`
        );
      }
    }
  }
  return [
    {
      type: 'repo.moved',
      actorId: actor.principalId,
      tenantId: repo.tenantId,
      groupId: targetGroup.groupId,
      repoId,
      ownerId: repo.ownerId,
      payload: {
        repoId,
        tenantId: repo.tenantId,
        previousGroupId: repo.groupId,
        targetGroupId: targetGroup.groupId
      }
    }
  ];
}

export interface PlannedMergeRepoResult {
  events: AppendBridgeEventInput[];
  sourceRepoId: string;
  targetRepoId: string;
  mergedEventsCount: number;
  duplicateEventsSkipped: number;
}

export function planMergeRepo(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  sourceRepoId: string,
  rawInput: unknown,
  sourceStreamEvents: BridgeEvent[]
): PlannedMergeRepoResult {
  const source = projection.repos[sourceRepoId];
  if (!source) throw new BridgeError(404, 'REPO_NOT_FOUND', `Repository "${sourceRepoId}" not found.`);
  const sourceAuth = evaluateRepoAuthority(projection, actor, sourceRepoId);
  if (!sourceAuth.canManageRepo) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Repo Owner, Group Owner, or Tenant Owner authority on the source stream to merge it.'
    );
  }
  if (source.status !== 'active') {
    if (source.mergedIntoRepoId) {
      throw new BridgeError(
        409,
        'REPO_MERGED',
        `Repository "${sourceRepoId}" has already been merged into "${source.mergedIntoRepoId}".`
      );
    }
    throw new BridgeError(409, 'REPO_ARCHIVED', `Archived repository "${sourceRepoId}" cannot be merged.`);
  }

  const input = MergeRepoInputSchema.parse(rawInput);
  if (input.targetRepoId === sourceRepoId) {
    throw new BridgeError(409, 'SELF_MERGE_DENIED', 'Cannot merge a repository stream into itself.');
  }

  const target = projection.repos[input.targetRepoId];
  if (!target) {
    throw new BridgeError(404, 'REPO_NOT_FOUND', `Target repository "${input.targetRepoId}" not found.`);
  }
  const targetAuth = evaluateRepoAuthority(projection, actor, target.repoId);
  if (!targetAuth.canManageRepo) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Repo Owner, Group Owner, or Tenant Owner authority on the target stream to merge into it.'
    );
  }
  if (target.status !== 'active') {
    throw new BridgeError(
      409,
      'REPO_ARCHIVED',
      `Target repository "${target.repoId}" is archived and cannot receive merged events.`
    );
  }
  if (source.tenantId !== target.tenantId) {
    throw new BridgeError(
      409,
      'CROSS_TENANT_MERGE_DENIED',
      'Streams can only be merged within the same Tenant.'
    );
  }

  const copiedEvents: AppendBridgeEventInput[] = [];
  const seenSourceEventIds = new Set<string>();
  let duplicateEventsSkipped = 0;

  for (const ev of sourceStreamEvents) {
    if (ev.type !== 'stream.event.ingested' || ev.repoId !== sourceRepoId) continue;
    const rawSourceEventId = typeof ev.payload.sourceEventId === 'string' && ev.payload.sourceEventId
      ? ev.payload.sourceEventId
      : ev.id;
    if (
      projection.hasIngestedSourceEvent(target.repoId, rawSourceEventId) ||
      seenSourceEventIds.has(rawSourceEventId)
    ) {
      duplicateEventsSkipped += 1;
      continue;
    }
    seenSourceEventIds.add(rawSourceEventId);

    copiedEvents.push({
      type: 'stream.event.ingested',
      actorId: actor.principalId,
      tenantId: target.tenantId,
      groupId: target.groupId,
      repoId: target.repoId,
      ownerId: target.ownerId,
      ...(ev.correlationId ? { correlationId: ev.correlationId } : {}),
      ...(ev.causationId ? { causationId: ev.causationId } : {}),
      timestamp: ev.timestamp,
      payload: {
        ...ev.payload,
        repoId: target.repoId,
        sourceEventId: rawSourceEventId,
        mergedFromRepoId: sourceRepoId
      }
    });
  }

  const mergedTags = Array.from(new Set([...target.tags, ...source.tags])).sort().slice(0, 24);
  const inheritedWorkspaceId = !target.workspaceId && source.workspaceId ? source.workspaceId : undefined;
  const inheritedRemoteUrl = !target.remoteUrl && source.remoteUrl ? source.remoteUrl : undefined;

  const mergeEvent: AppendBridgeEventInput = {
    type: 'repo.merged',
    actorId: actor.principalId,
    tenantId: target.tenantId,
    groupId: target.groupId,
    repoId: target.repoId,
    ownerId: target.ownerId,
    payload: {
      sourceRepoId: source.repoId,
      sourceSlug: source.slug,
      sourceName: source.name,
      sourceGroupId: source.groupId,
      targetRepoId: target.repoId,
      targetGroupId: target.groupId,
      mergedEventsCount: copiedEvents.length,
      duplicateEventsSkipped,
      mergedTags,
      ...(inheritedWorkspaceId ? { inheritedWorkspaceId } : {}),
      ...(inheritedRemoteUrl ? { inheritedRemoteUrl } : {})
    }
  };

  return {
    events: [...copiedEvents, mergeEvent],
    sourceRepoId: source.repoId,
    targetRepoId: target.repoId,
    mergedEventsCount: copiedEvents.length,
    duplicateEventsSkipped
  };
}

export function planTransferRepoOwnership(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  repoId: string,
  rawInput: unknown
): AppendBridgeEventInput[] {
  const repo = projection.repos[repoId];
  if (!repo) throw new BridgeError(404, 'REPO_NOT_FOUND', `Repository "${repoId}" not found.`);
  const auth = evaluateRepoAuthority(projection, actor, repoId);
  if (!auth.canTransferOwnership) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Repo Owner, Group Owner, or Tenant Owner authority to transfer ownership.'
    );
  }
  const input = TransferRepoOwnershipInputSchema.parse(rawInput);
  return [
    {
      type: 'repo.ownership.transferred',
      actorId: actor.principalId,
      tenantId: repo.tenantId,
      groupId: repo.groupId,
      repoId,
      ownerId: input.newOwnerId,
      payload: {
        repoId,
        previousOwnerId: repo.ownerId,
        newOwnerId: input.newOwnerId,
        previousOwnerRole: input.previousOwnerRole
      }
    }
  ];
}

export function planArchiveRepo(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  repoId: string
): AppendBridgeEventInput[] {
  const repo = projection.repos[repoId];
  if (!repo) throw new BridgeError(404, 'REPO_NOT_FOUND', `Repository "${repoId}" not found.`);
  const auth = evaluateRepoAuthority(projection, actor, repoId);
  if (!auth.canManageRepo) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Repo Owner, Group Owner, or Tenant Owner authority.'
    );
  }
  if (repo.status === 'archived') {
    throw new BridgeError(409, 'ALREADY_ARCHIVED', `Repository "${repoId}" is already archived.`);
  }
  return [
    {
      type: 'repo.archived',
      actorId: actor.principalId,
      tenantId: repo.tenantId,
      groupId: repo.groupId,
      repoId,
      ownerId: repo.ownerId,
      payload: { repoId }
    }
  ];
}

export function planGrantRepoRole(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  repoId: string,
  principalId: string,
  role: RepoRole
): AppendBridgeEventInput[] {
  const repo = projection.repos[repoId];
  if (!repo) throw new BridgeError(404, 'REPO_NOT_FOUND', `Repository "${repoId}" not found.`);
  const auth = evaluateRepoAuthority(projection, actor, repoId);
  if (!auth.canManageMembers) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Repo Owner, Group Owner, or Tenant Owner authority to manage repo roles.'
    );
  }
  const parsed = GrantRepoRoleInputSchema.parse({ principalId, role });
  if (repo.ownerId === parsed.principalId && parsed.role !== 'owner') {
    throw new BridgeError(
      409,
      'PRIMARY_REPO_OWNER',
      'Transfer repository ownership before demoting the primary Repo Owner.'
    );
  }
  return [
    {
      type: 'repo.role.granted',
      actorId: actor.principalId,
      tenantId: repo.tenantId,
      groupId: repo.groupId,
      repoId,
      ownerId: repo.ownerId,
      payload: {
        repoId,
        principalId: parsed.principalId,
        role: parsed.role
      }
    }
  ];
}

export function planRevokeRepoRole(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  repoId: string,
  principalId: string
): AppendBridgeEventInput[] {
  const repo = projection.repos[repoId];
  if (!repo) throw new BridgeError(404, 'REPO_NOT_FOUND', `Repository "${repoId}" not found.`);
  const auth = evaluateRepoAuthority(projection, actor, repoId);
  if (!auth.canManageMembers) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Repo Owner, Group Owner, or Tenant Owner authority to revoke repo roles.'
    );
  }
  if (repo.ownerId === principalId) {
    throw new BridgeError(
      409,
      'PRIMARY_REPO_OWNER',
      'Transfer repository ownership before revoking the primary Repo Owner.'
    );
  }
  return [
    {
      type: 'repo.role.revoked',
      actorId: actor.principalId,
      tenantId: repo.tenantId,
      groupId: repo.groupId,
      repoId,
      ownerId: repo.ownerId,
      payload: { repoId, principalId }
    }
  ];
}

export interface PlannedIngestionResult {
  events: AppendBridgeEventInput[];
  acceptedCount: number;
  duplicateCount: number;
}

const VALID_AGENT_KINDS = new Set<StreamAgentKind>([
  'harness',
  'subagent',
  'chat',
  'subprocess',
  'worker',
  'officer'
]);
const VALID_AGENT_STATUSES = new Set<StreamAgentStatus>([
  'starting',
  'running',
  'idle',
  'completed',
  'failed',
  'crashed',
  'stopped'
]);
const VALID_TASK_KINDS = new Set<StreamTaskKind>([
  'subprocess',
  'subagent',
  'chat',
  'command',
  'workflow'
]);
const VALID_TASK_STATUSES = new Set<StreamTaskStatus>([
  'queued',
  'running',
  'blocked',
  'completed',
  'failed',
  'crashed',
  'cancelled'
]);
const VALID_TASK_PHASES = new Set<StreamTaskPhase>([
  'spawn',
  'enrich',
  'progress',
  'output',
  'chat',
  'complete',
  'fail',
  'crash'
]);

function boundedString(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined;
}

function finiteNonNegInt(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.round(val) : undefined;
}

function parseExitCode(val: unknown): number | null | undefined {
  if (val === null) return null;
  if (typeof val === 'number' && Number.isFinite(val)) return Math.round(val);
  return undefined;
}

function asPlainObject(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

export function extractStreamAgentMeta(
  payload: Record<string, unknown>,
  eventType: string
): StreamAgentMeta | undefined {
  const raw = asPlainObject(payload.agent);
  if (!raw) return undefined;
  const id = boundedString(raw.id, 128);
  if (!id) return undefined;
  const defaultStatus: StreamAgentStatus =
    eventType === 'exec.completed'
      ? 'completed'
      : eventType === 'exec.failed'
        ? 'failed'
        : eventType === 'exec.crashed'
          ? 'crashed'
          : 'running';
  const kindRaw = typeof raw.kind === 'string' ? (raw.kind as StreamAgentKind) : undefined;
  const statusRaw = typeof raw.status === 'string' ? (raw.status as StreamAgentStatus) : undefined;
  const pid = finiteNonNegInt(raw.pid) ?? finiteNonNegInt(payload.pid);
  const exitCode = parseExitCode(raw.exitCode ?? payload.exitCode);
  const signal =
    raw.signal === null || payload.signal === null
      ? null
      : boundedString(raw.signal ?? payload.signal, 32);

  return {
    id,
    name: boundedString(raw.name, 160) ?? id,
    role: boundedString(raw.role, 80) ?? 'subprocess',
    kind: kindRaw && VALID_AGENT_KINDS.has(kindRaw) ? kindRaw : 'subprocess',
    ...(boundedString(raw.harness, 80) ? { harness: boundedString(raw.harness, 80) } : {}),
    status: statusRaw && VALID_AGENT_STATUSES.has(statusRaw) ? statusRaw : defaultStatus,
    ...(boundedString(raw.parentAgentId, 128) ? { parentAgentId: boundedString(raw.parentAgentId, 128) } : {}),
    ...(boundedString(raw.rootAgentId, 128) ? { rootAgentId: boundedString(raw.rootAgentId, 128) } : {}),
    ...(boundedString(raw.taskStreamId, 128) ? { taskStreamId: boundedString(raw.taskStreamId, 128) } : {}),
    ...(boundedString(raw.parentTaskStreamId, 128)
      ? { parentTaskStreamId: boundedString(raw.parentTaskStreamId, 128) }
      : {}),
    ...(pid && pid > 0 ? { pid } : {}),
    ...(boundedString(raw.command ?? payload.command, 400)
      ? { command: boundedString(raw.command ?? payload.command, 400) }
      : {}),
    ...(boundedString(raw.cwd ?? payload.cwd, 300) ? { cwd: boundedString(raw.cwd ?? payload.cwd, 300) } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal !== undefined ? { signal } : {})
  };
}

export function extractStreamTaskMeta(
  payload: Record<string, unknown>,
  eventType: string,
  fallbackSummary: string,
  correlationId?: string,
  agent?: StreamAgentMeta
): StreamTaskMeta | undefined {
  const raw = asPlainObject(payload.taskStream);
  const command = boundedString(raw?.command ?? payload.command, 400);
  if (!raw) {
    // Also surface standalone exec.* subprocess events carrying a command even when taskStream wasn't set
    if (!eventType.startsWith('exec.') || !command) return undefined;
    const synthId =
      boundedString(correlationId, 128) ??
      boundedString(agent?.taskStreamId, 128) ??
      `cmd-${command.slice(0, 48).replace(/[^a-zA-Z0-9._-]+/g, '-')}`;
    const synthStatus: StreamTaskStatus =
      eventType === 'exec.completed'
        ? 'completed'
        : eventType === 'exec.failed'
          ? 'failed'
          : eventType === 'exec.crashed'
            ? 'crashed'
            : 'running';
    const synthPhase: StreamTaskPhase =
      eventType === 'exec.started'
        ? 'spawn'
        : eventType === 'exec.completed'
          ? 'complete'
          : eventType === 'exec.failed'
            ? 'fail'
            : 'crash';
    const pid = finiteNonNegInt(payload.pid);
    const durationMs = finiteNonNegInt(payload.durationMs);
    const exitCode = parseExitCode(payload.exitCode);
    return {
      id: synthId,
      title: command.slice(0, 160),
      kind: 'command',
      phase: synthPhase,
      status: synthStatus,
      ...(agent?.id ? { agentId: agent.id } : {}),
      ...(agent?.name ? { agentName: agent.name } : {}),
      ...(agent?.role ? { agentRole: agent.role } : {}),
      ...(agent?.parentAgentId ? { parentAgentId: agent.parentAgentId } : {}),
      ...(agent?.parentTaskStreamId ? { parentTaskStreamId: agent.parentTaskStreamId } : {}),
      command,
      ...(boundedString(payload.cwd, 300) ? { cwd: boundedString(payload.cwd, 300) } : {}),
      ...(pid && pid > 0 ? { pid } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(synthStatus === 'completed' ? { progressPct: 100 } : {})
    };
  }

  const id = boundedString(raw.id, 128) ?? boundedString(correlationId, 128);
  if (!id) return undefined;
  const defaultStatus: StreamTaskStatus =
    eventType === 'exec.completed'
      ? 'completed'
      : eventType === 'exec.failed'
        ? 'failed'
        : eventType === 'exec.crashed'
          ? 'crashed'
          : 'running';
  const defaultPhase: StreamTaskPhase =
    eventType === 'exec.started' || eventType === 'harness.switched'
      ? 'spawn'
      : eventType === 'exec.completed'
        ? 'complete'
        : eventType === 'exec.failed'
          ? 'fail'
          : eventType === 'exec.crashed'
            ? 'crash'
            : 'progress';
  const kindRaw = typeof raw.kind === 'string' ? (raw.kind as StreamTaskKind) : undefined;
  const statusRaw = typeof raw.status === 'string' ? (raw.status as StreamTaskStatus) : undefined;
  const phaseRaw =
    typeof (raw.phase ?? payload.phase) === 'string'
      ? ((raw.phase ?? payload.phase) as StreamTaskPhase)
      : undefined;
  const pid = finiteNonNegInt(raw.pid) ?? finiteNonNegInt(payload.pid);
  const durationMs = finiteNonNegInt(raw.durationMs) ?? finiteNonNegInt(payload.durationMs);
  const exitCode = parseExitCode(raw.exitCode ?? payload.exitCode);
  const signal =
    raw.signal === null || payload.signal === null
      ? null
      : boundedString(raw.signal ?? payload.signal, 32);
  const rawProgress = raw.progressPct ?? payload.progressPct;
  const progressPct =
    typeof rawProgress === 'number' && Number.isFinite(rawProgress)
      ? Math.max(0, Math.min(100, Math.round(rawProgress)))
      : undefined;
  const ch = raw.streamChannel ?? payload.streamChannel;
  const streamChannel =
    ch === 'stdout' || ch === 'stderr' || ch === 'status' || ch === 'chat' ? ch : undefined;

  return {
    id,
    title: boundedString(raw.title, 240) ?? fallbackSummary.slice(0, 200),
    kind: kindRaw && VALID_TASK_KINDS.has(kindRaw) ? kindRaw : 'subprocess',
    phase: phaseRaw && VALID_TASK_PHASES.has(phaseRaw) ? phaseRaw : defaultPhase,
    status: statusRaw && VALID_TASK_STATUSES.has(statusRaw) ? statusRaw : defaultStatus,
    ...(boundedString(raw.agentId ?? agent?.id, 128)
      ? { agentId: boundedString(raw.agentId ?? agent?.id, 128) }
      : {}),
    ...(boundedString(raw.agentName ?? agent?.name, 160)
      ? { agentName: boundedString(raw.agentName ?? agent?.name, 160) }
      : {}),
    ...(boundedString(raw.agentRole ?? agent?.role, 80)
      ? { agentRole: boundedString(raw.agentRole ?? agent?.role, 80) }
      : {}),
    ...(boundedString(raw.parentTaskStreamId ?? agent?.parentTaskStreamId, 128)
      ? { parentTaskStreamId: boundedString(raw.parentTaskStreamId ?? agent?.parentTaskStreamId, 128) }
      : {}),
    ...(boundedString(raw.parentAgentId ?? agent?.parentAgentId, 128)
      ? { parentAgentId: boundedString(raw.parentAgentId ?? agent?.parentAgentId, 128) }
      : {}),
    ...(boundedString(raw.rootTaskStreamId, 128)
      ? { rootTaskStreamId: boundedString(raw.rootTaskStreamId, 128) }
      : {}),
    ...(boundedString(raw.harness, 80) ? { harness: boundedString(raw.harness, 80) } : {}),
    ...(command ? { command } : {}),
    ...(boundedString(raw.cwd ?? payload.cwd, 300) ? { cwd: boundedString(raw.cwd ?? payload.cwd, 300) } : {}),
    ...(pid && pid > 0 ? { pid } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(progressPct !== undefined ? { progressPct } : {}),
    ...(streamChannel ? { streamChannel } : {}),
    ...(boundedString(raw.excerpt ?? payload.excerpt, 600)
      ? { excerpt: boundedString(raw.excerpt ?? payload.excerpt, 600) }
      : {}),
    ...(boundedString(raw.errorSignature ?? payload.errorSignature, 240)
      ? { errorSignature: boundedString(raw.errorSignature ?? payload.errorSignature, 240) }
      : {})
  };
}

export function extractStreamEnrichmentMeta(
  payload: Record<string, unknown>
): StreamEnrichmentMeta | undefined {
  const rawTask = asPlainObject(payload.taskStream);
  const raw = asPlainObject(payload.enrichment) ?? asPlainObject(rawTask?.enrichment);
  if (!raw) return undefined;
  const digest = boundedString(raw.digest, 128);
  if (!digest) return undefined;
  return {
    applied: Boolean(raw.applied ?? true),
    sourceSeq: finiteNonNegInt(raw.sourceSeq) ?? 0,
    digest,
    ...(finiteNonNegInt(raw.lessonsCount) !== undefined ? { lessonsCount: finiteNonNegInt(raw.lessonsCount) } : {}),
    ...(finiteNonNegInt(raw.directivesCount) !== undefined
      ? { directivesCount: finiteNonNegInt(raw.directivesCount) }
      : {}),
    ...(finiteNonNegInt(raw.decisionsCount) !== undefined
      ? { decisionsCount: finiteNonNegInt(raw.decisionsCount) }
      : {}),
    ...(finiteNonNegInt(raw.activeAgentsCount) !== undefined
      ? { activeAgentsCount: finiteNonNegInt(raw.activeAgentsCount) }
      : {}),
    ...(finiteNonNegInt(raw.activeTaskStreamsCount) !== undefined
      ? { activeTaskStreamsCount: finiteNonNegInt(raw.activeTaskStreamsCount) }
      : {})
  };
}

const MAX_TELEMETRY_EXCERPT_CHARS = 520;
const MAX_TELEMETRY_TOOL_CALLS = 12;
const MAX_TELEMETRY_JSON_BYTES = 4096;

function redactedBoundedString(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  const redacted = redactSecrets(trimmed);
  return redacted.length <= maxLen ? redacted : `${redacted.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function extractToolCallsTelemetry(payload: Record<string, unknown>): StreamToolCallTelemetry[] | undefined {
  const rawList = Array.isArray(payload.toolCalls)
    ? payload.toolCalls
    : Array.isArray(payload.tool_calls)
      ? payload.tool_calls
      : null;
  if (!rawList || rawList.length === 0) {
    const singleTool = redactedBoundedString(payload.toolName ?? payload.tool_name, 96);
    if (!singleTool) return undefined;
    const isErr = payload.isError === true || payload.is_error === true || payload.status === 'error';
    return [{ name: singleTool, status: isErr ? 'error' : 'ok' }];
  }

  const out: StreamToolCallTelemetry[] = [];
  for (const item of rawList) {
    if (out.length >= MAX_TELEMETRY_TOOL_CALLS) break;
    const rec = asPlainObject(item);
    if (!rec) continue;
    const name = redactedBoundedString(rec.name ?? rec.toolName ?? rec.tool, 96);
    if (!name) continue;
    let argsPreview = redactedBoundedString(rec.argsPreview ?? rec.args_preview, 180);
    if (!argsPreview && rec.args !== undefined && rec.args !== null) {
      if (typeof rec.args === 'string') {
        argsPreview = redactedBoundedString(rec.args, 180);
      } else if (typeof rec.args === 'object') {
        try {
          argsPreview = redactedBoundedString(JSON.stringify(rec.args), 180);
        } catch {
          // ignore circular
        }
      }
    }
    const rawStatus = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
    const status: StreamToolCallTelemetry['status'] =
      rawStatus === 'error' || rawStatus === 'failed' || rec.isError === true
        ? 'error'
        : rawStatus === 'pending'
          ? 'pending'
          : 'ok';
    const durationMs = finiteNonNegInt(rec.durationMs ?? rec.duration_ms);
    out.push({
      name,
      ...(argsPreview ? { argsPreview } : {}),
      status,
      ...(durationMs !== undefined ? { durationMs } : {})
    });
  }
  return out.length > 0 ? out : undefined;
}

export function extractStreamEventTelemetry(
  sourceEvent: NumberOneStreamEvent,
  ingestedAtMs: number
): StreamEventTelemetryDetail | undefined {
  const p = sourceEvent.payload ?? {};
  const detail: StreamEventTelemetryDetail = {};

  const explicitLatencyMs = finiteNonNegInt(p.latencyMs ?? p.latency_ms);
  if (explicitLatencyMs !== undefined) detail.latencyMs = explicitLatencyMs;

  const srcMs = Date.parse(sourceEvent.timestamp);
  if (Number.isFinite(srcMs) && Number.isFinite(ingestedAtMs)) {
    const delta = ingestedAtMs - srcMs;
    if (delta >= 0 && delta <= 86_400_000) {
      detail.ingestLatencyMs = Math.round(delta);
    }
  }

  const stepIndex = finiteNonNegInt(p.stepIndex ?? p.step_index);
  if (stepIndex !== undefined) detail.stepIndex = stepIndex;

  const model = redactedBoundedString(p.model ?? p.modelName, 120);
  if (model) detail.model = model;

  const turnRole = redactedBoundedString(p.role ?? p.turnRole, 48);
  if (turnRole) detail.turnRole = turnRole;

  const source = redactedBoundedString(p.source, 48);
  if (source) detail.source = source;

  const inputTokens = finiteNonNegInt(p.inputTokens ?? p.input_tokens);
  const outputTokens = finiteNonNegInt(p.outputTokens ?? p.output_tokens);
  const cacheReadTokens = finiteNonNegInt(p.cacheReadTokens ?? p.cache_read_tokens);
  const explicitTotalTokens = finiteNonNegInt(p.totalTokens ?? p.total_tokens);
  if (inputTokens !== undefined) detail.inputTokens = inputTokens;
  if (outputTokens !== undefined) detail.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) detail.cacheReadTokens = cacheReadTokens;
  const totalTokens =
    explicitTotalTokens ??
    (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined);
  if (totalTokens !== undefined) detail.totalTokens = totalTokens;
  if (inputTokens && inputTokens > 0 && cacheReadTokens !== undefined) {
    detail.cacheHitPct = Math.max(0, Math.min(100, Math.round((cacheReadTokens / inputTokens) * 100)));
  }

  const toolCalls = extractToolCallsTelemetry(p);
  const toolCallCount = finiteNonNegInt(p.toolCallCount ?? p.tool_call_count) ?? toolCalls?.length;
  if (toolCalls) detail.toolCalls = toolCalls;
  if (toolCallCount !== undefined && toolCallCount > 0) detail.toolCallCount = toolCallCount;

  // Filesystem & Git code churn metrics
  const linesAdded = finiteNonNegInt(p.linesAdded ?? p.insertions);
  const linesRemoved = finiteNonNegInt(p.linesRemoved ?? p.deletions);
  if (linesAdded !== undefined) detail.linesAdded = linesAdded;
  if (linesRemoved !== undefined) detail.linesRemoved = linesRemoved;

  const fileSizeBytes = finiteNonNegInt(p.sizeBytes ?? p.fileSizeBytes);
  if (fileSizeBytes !== undefined) detail.fileSizeBytes = fileSizeBytes;

  const diffPreview = redactedBoundedString(
    p.diffPreview ?? p.diffSnippet ?? p.diff ?? p.diffStat,
    MAX_TELEMETRY_EXCERPT_CHARS
  );
  if (diffPreview) detail.diffPreview = diffPreview;

  const branch = redactedBoundedString(p.branch, 120);
  if (branch) detail.branch = branch;
  const commitSha = redactedBoundedString(p.sha ?? p.commitSha ?? p.toSha, 64);
  if (commitSha) detail.commitSha = commitSha;
  const filesChanged =
    finiteNonNegInt(p.filesChanged) ??
    (Array.isArray(p.changedFiles) ? p.changedFiles.length : undefined);
  if (filesChanged !== undefined) detail.filesChanged = filesChanged;
  const insertions = finiteNonNegInt(p.insertions);
  if (insertions !== undefined) detail.insertions = insertions;
  const deletions = finiteNonNegInt(p.deletions);
  if (deletions !== undefined) detail.deletions = deletions;
  const commitSubject = redactedBoundedString(p.subject ?? p.commitSubject, 200);
  if (commitSubject) detail.commitSubject = commitSubject;

  // Execution stdout/stderr telemetry
  const stdoutBytes = finiteNonNegInt(p.stdoutBytes);
  const stderrBytes = finiteNonNegInt(p.stderrBytes);
  if (stdoutBytes !== undefined) detail.stdoutBytes = stdoutBytes;
  if (stderrBytes !== undefined) detail.stderrBytes = stderrBytes;
  const stdoutExcerpt = redactedBoundedString(p.stdoutExcerpt, MAX_TELEMETRY_EXCERPT_CHARS);
  if (stdoutExcerpt) detail.stdoutExcerpt = stdoutExcerpt;
  const stderrExcerpt = redactedBoundedString(p.stderrExcerpt, MAX_TELEMETRY_EXCERPT_CHARS);
  if (stderrExcerpt) detail.stderrExcerpt = stderrExcerpt;
  if (typeof p.timedOut === 'boolean') detail.timedOut = p.timedOut;
  if (p.signal === null) detail.signal = null;
  else {
    const sig = redactedBoundedString(p.signal, 32);
    if (sig) detail.signal = sig;
  }

  // Lessons, directives, crew, officer KPIs & issues
  const severity = redactedBoundedString(p.severity, 32);
  if (severity) detail.severity = severity;
  const rootCause = redactedBoundedString(p.rootCause, 280);
  if (rootCause) detail.rootCause = rootCause;
  const preventionRule = redactedBoundedString(p.preventionRule, 280);
  if (preventionRule) detail.preventionRule = preventionRule;
  if (Array.isArray(p.officers)) {
    const officers = p.officers
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => redactSecrets(x.trim()).slice(0, 48))
      .slice(0, 12);
    if (officers.length > 0) detail.officers = officers;
  }
  if (typeof p.consensusReached === 'boolean') detail.consensusReached = p.consensusReached;
  const officerRole = redactedBoundedString(p.officer ?? p.officerRole ?? p.role, 48);
  if (sourceEvent.type.startsWith('officer.') && officerRole) detail.officerRole = officerRole;
  const rawScore = typeof p.score === 'number' ? p.score : typeof p.kpiScore === 'number' ? p.kpiScore : undefined;
  if (rawScore !== undefined && Number.isFinite(rawScore)) {
    detail.kpiScore = Math.max(0, Math.min(100, Math.round(rawScore * 10) / 10));
  }
  const priority = redactedBoundedString(p.priority, 32);
  if (priority) detail.priority = priority;
  const issueId = redactedBoundedString(p.issueId, 96);
  if (issueId) detail.issueId = issueId;

  if (Object.keys(detail).length === 0) return undefined;

  // Enforce strict <= 4 KB JSON cap so journal/SSE payloads never bloat
  if (Buffer.byteLength(JSON.stringify(detail), 'utf8') > MAX_TELEMETRY_JSON_BYTES) {
    if (detail.diffPreview) detail.diffPreview = detail.diffPreview.slice(0, 240);
    if (detail.stdoutExcerpt) detail.stdoutExcerpt = detail.stdoutExcerpt.slice(0, 240);
    if (detail.stderrExcerpt) detail.stderrExcerpt = detail.stderrExcerpt.slice(0, 240);
    if (detail.toolCalls && detail.toolCalls.length > 6) {
      detail.toolCalls = detail.toolCalls.slice(0, 6).map((tc) => ({
        name: tc.name,
        ...(tc.argsPreview ? { argsPreview: tc.argsPreview.slice(0, 80) } : {}),
        ...(tc.status ? { status: tc.status } : {}),
        ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {})
      }));
    }
  }

  return detail;
}

/**
 * Plans non-blocking, idempotent ingestion of one or more Number One stream events into a RepoStream.
 * Verifies upstream Number One SHA-256 hashes and sequential prevHash linkage.
 */
export function planIngestStreamEvents(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  repoId: string,
  rawInput: unknown
): PlannedIngestionResult {
  const repo = projection.repos[repoId];
  if (!repo) throw new BridgeError(404, 'REPO_NOT_FOUND', `Repository "${repoId}" not found.`);
  const authority = evaluateRepoAuthority(projection, actor, repoId);
  if (!authority.canIngest) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Repo Owner, Group Collaborator, Group Owner, or Tenant Owner authority to ingest streams.'
    );
  }
  if (repo.status !== 'active') {
    if (repo.mergedIntoRepoId) {
      throw new BridgeError(
        409,
        'REPO_MERGED',
        `Repository "${repoId}" was merged into "${repo.mergedIntoRepoId}".`
      );
    }
    throw new BridgeError(409, 'REPO_ARCHIVED', `Repository "${repoId}" is archived.`);
  }
  if (!canIngestRepo(projection, actor, repoId)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Parent category or tenant is archived; stream ingestion is disabled.'
    );
  }

  const parsed = IngestStreamPayloadSchema.parse(rawInput);
  const items = 'events' in parsed ? parsed.events : [parsed];

  const events: AppendBridgeEventInput[] = [];
  let duplicateCount = 0;

  let expectedSeq = repo.metrics.lastSourceSeq;
  let expectedPrevHash = repo.metrics.lastSourceHash;
  const seenInBatch = new Set<string>();
  const recomputedHashById = new Map<string, string>();
  const batchBackfillLinks = new Map<
    number,
    { id: string; hash: string; prevHash: string; hashValid: boolean }
  >();
  const conflictedBatchSeqs = new Set<number>();

  for (const item of items) {
    if (!isFullNumberOneEvent(item)) continue;
    if (projection.hasIngestedSourceEvent(repoId, item.id)) continue;
    const recomputed = computeNumberOneEventHash(item);
    recomputedHashById.set(item.id, recomputed);
    if (recomputed !== item.hash) continue;
    const existing = batchBackfillLinks.get(item.seq);
    if (existing && existing.id !== item.id) {
      conflictedBatchSeqs.add(item.seq);
      batchBackfillLinks.delete(item.seq);
    } else if (!conflictedBatchSeqs.has(item.seq)) {
      batchBackfillLinks.set(item.seq, {
        id: item.id,
        hash: item.hash,
        prevHash: item.prevHash,
        hashValid: true
      });
    }
  }

  for (const item of items) {
    let sourceEvent: NumberOneStreamEvent;
    let chainVerified = true;
    let chainStatus: ChainIntegrityStatus = 'verified';

    if (isFullNumberOneEvent(item)) {
      sourceEvent = item;
      if (
        projection.hasIngestedSourceEvent(repoId, sourceEvent.id) ||
        seenInBatch.has(sourceEvent.id)
      ) {
        duplicateCount++;
        continue;
      }

      const recomputed =
        recomputedHashById.get(sourceEvent.id) ?? computeNumberOneEventHash(sourceEvent);
      if (recomputed !== sourceEvent.hash) {
        chainVerified = false;
        chainStatus = 'hash_mismatch';
      } else if (
        sourceEvent.seq === expectedSeq + 1 &&
        sourceEvent.prevHash === expectedPrevHash
      ) {
        chainVerified = true;
        chainStatus = 'verified';
      } else if (
        !conflictedBatchSeqs.has(sourceEvent.seq) &&
        sourceEvent.seq < expectedSeq &&
        projection.canBackfillSourceEvent(repoId, sourceEvent, batchBackfillLinks)
      ) {
        chainVerified = true;
        chainStatus = 'verified';
      } else {
        chainVerified = false;
        chainStatus = 'gap_detected';
      }

      if (sourceEvent.seq >= expectedSeq) {
        expectedSeq = sourceEvent.seq;
        expectedPrevHash = sourceEvent.hash;
      }
    } else {
      // Synthesize a valid, cryptographically chained Number One v1 StreamEvent
      const id = item.sourceEventId?.trim() || generateUlid();
      if (
        item.sourceEventId &&
        (projection.hasIngestedSourceEvent(repoId, id) || seenInBatch.has(id))
      ) {
        duplicateCount++;
        continue;
      }
      const nextSeq = expectedSeq + 1;
      const timestamp = item.timestamp ?? new Date().toISOString();
      const mergedPayload: Record<string, unknown> = { ...item.payload };
      if (item.promptId !== undefined) mergedPayload.promptId = item.promptId;
      if (item.input !== undefined) mergedPayload.input = item.input;
      if (item.inference !== undefined) {
        mergedPayload.inference = item.inference;
      } else if (item.thinking !== undefined) {
        mergedPayload.inference = item.thinking;
      }
      if (item.output !== undefined) mergedPayload.output = item.output;
      if (item.model !== undefined) mergedPayload.model = item.model;
      if (item.latencyMs !== undefined) mergedPayload.latencyMs = item.latencyMs;
      if (item.inputTokens !== undefined) mergedPayload.inputTokens = item.inputTokens;
      if (item.outputTokens !== undefined) mergedPayload.outputTokens = item.outputTokens;
      if (item.cacheReadTokens !== undefined) mergedPayload.cacheReadTokens = item.cacheReadTokens;
      if (item.stepIndex !== undefined) mergedPayload.stepIndex = item.stepIndex;
      if (item.linesAdded !== undefined) mergedPayload.linesAdded = item.linesAdded;
      if (item.linesRemoved !== undefined) mergedPayload.linesRemoved = item.linesRemoved;

      const fallbackSummarySource =
        item.input?.trim() || item.output?.trim() || item.inference?.trim() || item.thinking?.trim() || item.type;
      const resolvedSummary =
        item.summary && item.summary.trim().length > 0
          ? item.summary.trim()
          : `Prompt: ${fallbackSummarySource.replace(/\s+/g, ' ').slice(0, 180)}`;

      const base: Omit<NumberOneStreamEvent, 'hash'> = {
        schemaVersion: 1,
        id,
        seq: nextSeq,
        timestamp,
        type: item.type,
        actor: item.actor ?? {
          kind: 'human',
          id: actor.principalId,
          name: actor.displayName
        },
        harness: item.harness,
        sessionId: item.sessionId ?? `session-${id.slice(0, 10)}`,
        ...(item.causationId ? { causationId: item.causationId } : {}),
        ...(item.correlationId ? { correlationId: item.correlationId } : {}),
        summary: resolvedSummary,
        tags: Array.from(new Set(item.tags)).sort(),
        affectedPaths: Array.from(new Set(item.affectedPaths)).sort(),
        payload: mergedPayload,
        blobs: [],
        prevHash: expectedPrevHash
      };
      const hash = computeNumberOneEventHash(base);
      sourceEvent = { ...base, hash };
      expectedSeq = nextSeq;
      expectedPrevHash = hash;
    }

    seenInBatch.add(sourceEvent.id);

    const payloadBytes = Buffer.byteLength(JSON.stringify(sourceEvent.payload ?? {}), 'utf8');
    const blobBytes = sourceEvent.blobs.reduce((acc, b) => acc + b.sizeBytes, 0);
    const category = classifyNumberOneEvent(sourceEvent.type);
    const promptTrace = extractPromptTraceFromEvent(sourceEvent);

    const issueId =
      typeof sourceEvent.payload.issueId === 'string' ? sourceEvent.payload.issueId : undefined;
    const officerRole =
      typeof sourceEvent.payload.officer === 'string'
        ? sourceEvent.payload.officer
        : typeof sourceEvent.payload.role === 'string'
          ? sourceEvent.payload.role
          : undefined;
    const kpiScore =
      typeof sourceEvent.payload.score === 'number'
        ? sourceEvent.payload.score
        : typeof sourceEvent.payload.kpiScore === 'number'
          ? sourceEvent.payload.kpiScore
          : undefined;

    const agentMeta = extractStreamAgentMeta(sourceEvent.payload, sourceEvent.type);
    const taskMeta = extractStreamTaskMeta(
      sourceEvent.payload,
      sourceEvent.type,
      sourceEvent.summary,
      sourceEvent.correlationId,
      agentMeta
    );
    const enrichmentMeta = extractStreamEnrichmentMeta(sourceEvent.payload);
    const command = boundedString(sourceEvent.payload.command, 400);
    const pid = finiteNonNegInt(sourceEvent.payload.pid);
    const exitCode = parseExitCode(sourceEvent.payload.exitCode);
    const durationMs = finiteNonNegInt(sourceEvent.payload.durationMs);
    const telemetry = extractStreamEventTelemetry(sourceEvent, Date.now());

    events.push({
      type: 'stream.event.ingested',
      actorId: actor.principalId,
      tenantId: repo.tenantId,
      groupId: repo.groupId,
      repoId: repo.repoId,
      ownerId: repo.ownerId,
      correlationId: sourceEvent.correlationId ?? taskMeta?.id,
      causationId: sourceEvent.causationId,
      payload: {
        repoId: repo.repoId,
        sourceEventId: sourceEvent.id,
        sourceSeq: sourceEvent.seq,
        sourceTimestamp: sourceEvent.timestamp,
        sourceType: sourceEvent.type,
        category,
        sourceActor: sourceEvent.actor,
        harness: sourceEvent.harness,
        sessionId: sourceEvent.sessionId,
        summary: sourceEvent.summary,
        tags: sourceEvent.tags,
        affectedPaths: sourceEvent.affectedPaths,
        payloadBytes,
        blobCount: sourceEvent.blobs.length,
        blobBytes,
        sourceHash: sourceEvent.hash,
        sourcePrevHash: sourceEvent.prevHash,
        chainVerified,
        chainStatus,
        issueId,
        officerRole,
        kpiScore,
        ...(promptTrace ? { promptTrace } : {}),
        ...(agentMeta ? { agent: agentMeta } : {}),
        ...(taskMeta ? { taskStream: taskMeta } : {}),
        ...(enrichmentMeta ? { enrichment: enrichmentMeta } : {}),
        ...(command ? { command } : {}),
        ...(pid && pid > 0 ? { pid } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(telemetry ? { telemetry } : {})
      }
    });
  }

  return {
    events,
    acceptedCount: events.length,
    duplicateCount
  };
}
