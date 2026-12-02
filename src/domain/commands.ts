import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { hashObject, sha256Hex } from '../core/hash.js';
import { redactSecrets } from '../core/redactor.js';
import {
  AppendBridgeEventInput,
  AuthenticatedPrincipal,
  ChainIntegrityStatus,
  classifyNumberOneEvent,
  GroupRole,
  GroupRoleSchema,
  NUMBERONE_EVENT_TYPES,
  NumberOneActorSchema,
  NumberOneStreamEvent,
  NumberOneStreamEventSchema,
  PrincipalIdSchema,
  PromptTraceView,
  RepoRole,
  RepoRoleSchema,
  SlugSchema,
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

export const RegisterPrincipalInputSchema = z.object({
  principalId: PrincipalIdSchema,
  displayName: z.string().min(1).max(120),
  kind: z.enum(['human', 'service', 'system']).default('human'),
  email: z.string().email().optional()
});

export const IssueTokenInputSchema = z.object({
  principalId: PrincipalIdSchema,
  label: z.string().min(1).max(80).default('default'),
  scopes: z.array(z.string().min(1)).default(['*'])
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
    type: z.enum(NUMBERONE_EVENT_TYPES),
    summary: z.string().min(1).max(1000).optional(),
    actor: NumberOneActorSchema.optional(),
    harness: z.string().min(1).max(80).default('cli'),
    sessionId: z.string().min(1).max(120).optional(),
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
  _projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  rawInput: unknown
): { events: AppendBridgeEventInput[]; principalId: string } {
  const input = RegisterPrincipalInputSchema.parse(rawInput);
  if (!actor.isSystemAdmin && input.principalId !== actor.principalId) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Only a System Admin may register another principal.'
    );
  }
  return {
    principalId: input.principalId,
    events: [
      {
        type: 'principal.registered',
        actorId: actor.principalId,
        payload: {
          principalId: input.principalId,
          displayName: input.displayName,
          kind: input.kind,
          email: input.email
        }
      }
    ]
  };
}

export function planIssueApiToken(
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
  const rawSecret = randomBytes(24).toString('base64url');
  const rawToken = `n1b_${rawSecret}`;
  const prefix = rawToken.slice(0, 12);
  const tokenHash = sha256Hex(rawToken);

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
      tokenHash,
      prefix,
      scopes: input.scopes
    }
  });

  return { events, tokenId, rawToken, prefix };
}

export function planCreateTenant(
  projection: BridgeProjection,
  actor: AuthenticatedPrincipal,
  rawInput: unknown
): { events: AppendBridgeEventInput[]; tenantId: string } {
  const input = CreateTenantInputSchema.parse(rawInput);
  const ownerId = input.ownerId ?? actor.principalId;

  if (!actor.isSystemAdmin && ownerId !== actor.principalId) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Only a System Admin may assign a different initial Tenant Owner.'
    );
  }

  for (const existing of Object.values(projection.tenants)) {
    if (existing.slug === input.slug && existing.status === 'active') {
      throw new BridgeError(409, 'TENANT_SLUG_EXISTS', `Tenant slug "${input.slug}" already exists.`);
    }
  }

  const tenantId = `ten_${generateUlid()}`;
  return {
    tenantId,
    events: [
      {
        type: 'tenant.created',
        actorId: actor.principalId,
        tenantId,
        ownerId,
        payload: {
          tenantId,
          slug: input.slug,
          name: input.name,
          description: input.description,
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
  const input = UpdateTenantInputSchema.parse(rawInput);
  return [
    {
      type: 'tenant.updated',
      actorId: actor.principalId,
      tenantId,
      ownerId: tenant.ownerId,
      payload: { tenantId, ...input }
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
  return [
    {
      type: 'tenant.archived',
      actorId: actor.principalId,
      tenantId,
      ownerId: tenant.ownerId,
      payload: { tenantId }
    }
  ];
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
  for (const existing of Object.values(projection.groups)) {
    if (existing.tenantId === tenantId && existing.slug === input.slug && existing.status === 'active') {
      throw new BridgeError(
        409,
        'GROUP_SLUG_EXISTS',
        `Group slug "${input.slug}" already exists in tenant "${tenant.slug}".`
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
          name: input.name,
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
  const input = UpdateGroupInputSchema.parse(rawInput);
  return [
    {
      type: 'group.updated',
      actorId: actor.principalId,
      tenantId: group.tenantId,
      groupId,
      payload: { groupId, ...input }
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
  if (group.status === 'archived') {
    throw new BridgeError(409, 'ALREADY_ARCHIVED', `Group "${groupId}" is already archived.`);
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

  for (const existing of Object.values(projection.repos)) {
    if (existing.groupId === groupId && existing.slug === input.slug && existing.status === 'active') {
      throw new BridgeError(
        409,
        'REPO_SLUG_EXISTS',
        `Repo slug "${input.slug}" already exists in group "${group.slug}".`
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
          name: input.name,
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
  const input = UpdateRepoInputSchema.parse(rawInput);
  return [
    {
      type: 'repo.updated',
      actorId: actor.principalId,
      tenantId: repo.tenantId,
      groupId: repo.groupId,
      repoId,
      ownerId: repo.ownerId,
      payload: { repoId, ...input }
    }
  ];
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
  if (!canIngestRepo(projection, actor, repoId)) {
    throw new BridgeError(
      403,
      'FORBIDDEN',
      'Requires Repo Owner, Group Collaborator, Group Owner, or Tenant Owner authority to ingest streams.'
    );
  }

  const parsed = IngestStreamPayloadSchema.parse(rawInput);
  const items = 'events' in parsed ? parsed.events : [parsed];

  const events: AppendBridgeEventInput[] = [];
  let duplicateCount = 0;

  let expectedSeq = repo.metrics.lastSourceSeq;
  let expectedPrevHash = repo.metrics.lastSourceHash;
  const seenInBatch = new Set<string>();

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

      const recomputed = computeNumberOneEventHash(sourceEvent);
      if (recomputed !== sourceEvent.hash) {
        chainVerified = false;
        chainStatus = 'hash_mismatch';
      } else if (
        sourceEvent.seq !== expectedSeq + 1 ||
        sourceEvent.prevHash !== expectedPrevHash
      ) {
        chainVerified = false;
        chainStatus = 'gap_detected';
      }

      if (sourceEvent.seq >= expectedSeq) {
        expectedSeq = sourceEvent.seq;
        expectedPrevHash = sourceEvent.hash;
      }
    } else {
      // Synthesize a valid, cryptographically chained Number One v1 StreamEvent
      const nextSeq = expectedSeq + 1;
      const id = generateUlid();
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

    events.push({
      type: 'stream.event.ingested',
      actorId: actor.principalId,
      tenantId: repo.tenantId,
      groupId: repo.groupId,
      repoId: repo.repoId,
      ownerId: repo.ownerId,
      correlationId: sourceEvent.correlationId,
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
        ...(promptTrace ? { promptTrace } : {})
      }
    });
  }

  return {
    events,
    acceptedCount: events.length,
    duplicateCount
  };
}
