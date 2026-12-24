import { z } from 'zod';

/**
 * Exact upstream `@shadow-software-platform/numberone` v1 event types so `.numberone/stream/events/*.json`
 * files ingest natively without schema translation.
 */
export const NUMBERONE_EVENT_TYPES = [
  // Workspace lifecycle
  'workspace.attached',
  'workspace.snapshot',
  'workspace.detached',
  // Filesystem changes
  'fs.created',
  'fs.modified',
  'fs.deleted',
  'fs.renamed',
  // Git lifecycle
  'git.commit',
  'git.checkout',
  'git.merge',
  'git.rebase',
  'git.push',
  'git.tag',
  // Execution, tests, crashes
  'exec.started',
  'exec.completed',
  'exec.failed',
  'exec.crashed',
  // AI/Human conversation, thinking, context transitions
  'chat.turn',
  'chat.thinking',
  'attempt.failed',
  'context.compacted',
  'harness.switched',
  // Issues / Scrum work items
  'issue.opened',
  'issue.updated',
  'issue.resolved',
  'issue.reopened',
  // Institutional memory & decisions
  'lesson.captured',
  'lesson.verified',
  'lesson.applied',
  'lesson.superseded',
  'decision.recorded',
  // Authoritative oversight
  'directive.issued',
  'directive.superseded',
  'arbitration.decided',
  // Bridge Crew orchestration
  'crew.assembled',
  'crew.opinion',
  'crew.challenge',
  'crew.consensus',
  'crew.veto',
  // Continuous empirically-verified KPI evolution
  'officer.kpi.measured',
  'officer.knowledge.proposed',
  'officer.knowledge.rejected',
  'officer.knowledge.updated',
  'officer.knowledge.reverted',
  // Living whitepaper & proof ledger
  'whitepaper.synced',
  'whitepaper.verified',
  // Distributed persistence & release propagation
  'sync.pushed',
  'sync.pulled',
  'sync.reconciled',
  'release.published',
  'release.applied'
] as const;

export type NumberOneEventType = (typeof NUMBERONE_EVENT_TYPES)[number];

export const STREAM_EVENT_CATEGORIES = [
  'workspace',
  'filesystem',
  'git',
  'execution',
  'chat',
  'issues',
  'memory',
  'authority',
  'crew',
  'kpi',
  'sync'
] as const;

export type StreamEventCategory = (typeof STREAM_EVENT_CATEGORIES)[number];

export function classifyNumberOneEvent(type: NumberOneEventType): StreamEventCategory {
  if (type.startsWith('workspace.')) return 'workspace';
  if (type.startsWith('fs.')) return 'filesystem';
  if (type.startsWith('git.')) return 'git';
  if (type.startsWith('exec.')) return 'execution';
  if (
    type.startsWith('chat.') ||
    type === 'attempt.failed' ||
    type === 'context.compacted' ||
    type === 'harness.switched'
  ) {
    return 'chat';
  }
  if (type.startsWith('issue.')) return 'issues';
  if (type.startsWith('lesson.') || type.startsWith('decision.')) return 'memory';
  if (type.startsWith('directive.') || type.startsWith('arbitration.')) return 'authority';
  if (type.startsWith('crew.')) return 'crew';
  if (type.startsWith('officer.')) return 'kpi';
  if (type.startsWith('whitepaper.') || type.startsWith('release.') || type.startsWith('sync.')) {
    return 'sync';
  }
  return 'sync';
}

export const NumberOneActorKindSchema = z.enum([
  'human',
  'ai-agent',
  'numberone',
  'officer',
  'watcher',
  'git-hook',
  'external-sync'
]);

export type NumberOneActorKind = z.infer<typeof NumberOneActorKindSchema>;

export const NumberOneActorSchema = z.object({
  kind: NumberOneActorKindSchema,
  id: z.string().min(1),
  name: z.string().optional()
});

export type NumberOneActor = z.infer<typeof NumberOneActorSchema>;

export const NumberOneBlobRefSchema = z.object({
  key: z.string().min(1),
  sha256: z.string().length(64),
  uri: z.string().startsWith('n1://fallback/'),
  sizeBytes: z.number().int().nonnegative(),
  contentType: z.string().min(1)
});

export type NumberOneBlobRef = z.infer<typeof NumberOneBlobRefSchema>;

export const NumberOneStreamEventSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(10),
  seq: z.number().int().positive(),
  timestamp: z.string(),
  type: z.enum(NUMBERONE_EVENT_TYPES),
  actor: NumberOneActorSchema,
  harness: z.string().min(1),
  sessionId: z.string().min(1),
  causationId: z.string().optional(),
  correlationId: z.string().optional(),
  summary: z.string().min(1),
  tags: z.array(z.string()).default([]),
  affectedPaths: z.array(z.string()).default([]),
  payload: z.record(z.string(), z.unknown()).default({}),
  blobs: z.array(NumberOneBlobRefSchema).default([]),
  storageManifest: z
    .object({
      local: z.literal(true),
      fallbackBlobHashes: z.array(z.string()).default([]),
      remotes: z.record(z.string(), z.unknown()).default({})
    })
    .optional(),
  prevHash: z.string().length(64),
  hash: z.string().length(64)
});

export type NumberOneStreamEvent = z.infer<typeof NumberOneStreamEventSchema>;

/**
 * Hierarchical RBAC roles in strict order of authority:
 * - Tenant: owner > member
 * - Group:  group_owner > collaborator > reader
 * - Repo:   owner > reader
 */
export const TenantRoleSchema = z.enum(['owner', 'member']);
export type TenantRole = z.infer<typeof TenantRoleSchema>;

export const GroupRoleSchema = z.enum(['group_owner', 'collaborator', 'reader']);
export type GroupRole = z.infer<typeof GroupRoleSchema>;

export const RepoRoleSchema = z.enum(['owner', 'reader']);
export type RepoRole = z.infer<typeof RepoRoleSchema>;

export const TENANT_ROLE_RANK: Record<TenantRole, number> = {
  owner: 2,
  member: 1
};

export const GROUP_ROLE_RANK: Record<GroupRole, number> = {
  group_owner: 3,
  collaborator: 2,
  reader: 1
};

export const REPO_ROLE_RANK: Record<RepoRole, number> = {
  owner: 2,
  reader: 1
};

export const SlugSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/, 'Slug must be lowercase alphanumeric with . _ or -');

export const PrincipalIdSchema = z
  .string()
  .min(2)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9:._@+-]*$/, 'Invalid principal identifier');

export const EntityStatusSchema = z.enum(['active', 'archived']);
export type EntityStatus = z.infer<typeof EntityStatusSchema>;

/**
 * Bridge-level event-sourcing event types. Every entity mutation, RBAC change,
 * and Number One stream ingestion is recorded as an immutable hash-chained BridgeEvent.
 */
export const BRIDGE_EVENT_TYPES = [
  'principal.registered',
  'principal.updated',
  'principal.deleted',
  'principal.password.set',
  'principal.token.issued',
  'principal.token.revoked',
  'device.key.registered',
  'device.key.revoked',
  'tenant.created',
  'tenant.updated',
  'tenant.merged',
  'tenant.archived',
  'tenant.role.granted',
  'tenant.role.revoked',
  'group.created',
  'group.updated',
  'group.archived',
  'group.role.granted',
  'group.role.revoked',
  'repo.registered',
  'repo.updated',
  'repo.moved',
  'repo.merged',
  'repo.ownership.transferred',
  'repo.archived',
  'repo.role.granted',
  'repo.role.revoked',
  'stream.event.ingested'
] as const;

export type BridgeEventType = (typeof BRIDGE_EVENT_TYPES)[number];

export const BridgeEventSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(10),
  globalSeq: z.number().int().positive(),
  timestamp: z.string(),
  type: z.enum(BRIDGE_EVENT_TYPES),
  actorId: z.string().min(1),
  tenantId: z.string().optional(),
  groupId: z.string().optional(),
  repoId: z.string().optional(),
  ownerId: z.string().optional(),
  correlationId: z.string().optional(),
  causationId: z.string().optional(),
  payload: z.record(z.string(), z.unknown()),
  prevHash: z.string().length(64),
  hash: z.string().length(64)
});

export type BridgeEvent = z.infer<typeof BridgeEventSchema>;

export interface AppendBridgeEventInput {
  type: BridgeEventType;
  actorId: string;
  tenantId?: string;
  groupId?: string;
  repoId?: string;
  ownerId?: string;
  correlationId?: string;
  causationId?: string;
  payload: Record<string, unknown>;
  timestamp?: string;
}

export interface JournalHead {
  schemaVersion: 1;
  lastSeq: number;
  lastEventId: string | null;
  lastHash: string;
  activeSegment: number;
  updatedAt: string;
}

export interface JournalIntegrityReport {
  valid: boolean;
  totalEvents: number;
  segmentsChecked: number;
  headSeq: number;
  headHash: string;
  errors: string[];
  verifiedAt: string;
}

export type ChainIntegrityStatus = 'empty' | 'verified' | 'gap_detected' | 'hash_mismatch';

export type ActivityStatus = 'hot' | 'active' | 'idle' | 'dormant';

export interface GrowthBucket {
  bucketStartMs: number;
  bucketIso: string;
  events: number;
  bytes: number;
  tokens?: number;
  avgLatencyMs?: number;
  toolCalls?: number;
  errors?: number;
}

export interface StreamToolCallTelemetry {
  name: string;
  argsPreview?: string;
  status?: 'ok' | 'error' | 'pending';
  durationMs?: number;
}

export interface StreamEventTelemetryDetail {
  latencyMs?: number;
  ingestLatencyMs?: number;
  stepIndex?: number;
  model?: string;
  turnRole?: string;
  source?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
  cacheHitPct?: number;
  toolCallCount?: number;
  toolCalls?: StreamToolCallTelemetry[];
  linesAdded?: number;
  linesRemoved?: number;
  fileSizeBytes?: number;
  diffPreview?: string;
  branch?: string;
  commitSha?: string;
  filesChanged?: number;
  insertions?: number;
  deletions?: number;
  commitSubject?: string;
  stdoutBytes?: number;
  stderrBytes?: number;
  stdoutExcerpt?: string;
  stderrExcerpt?: string;
  timedOut?: boolean;
  signal?: string | null;
  severity?: string;
  rootCause?: string;
  preventionRule?: string;
  officers?: string[];
  consensusReached?: boolean;
  officerRole?: string;
  kpiScore?: number;
  priority?: string;
  issueId?: string;
}

export interface TopToolCount {
  name: string;
  count: number;
}

export interface StreamSessionSummary {
  sessionId: string;
  eventCount: number;
  totalBytes: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  toolCallsCount: number;
  errorsCount: number;
  lastModel?: string;
  lastHarness: string;
  lastEventType: NumberOneEventType;
  lastSummary: string;
  firstActivityAt: string;
  lastActivityAt: string;
  status: ActivityStatus;
}

export interface PromptTraceView {
  promptId?: string;
  input?: string;
  inference?: string;
  output?: string;
  model?: string;
  latencyMs?: number;
}

export type StreamAgentKind = 'harness' | 'subagent' | 'chat' | 'subprocess' | 'worker' | 'officer';

export type StreamAgentStatus =
  | 'starting'
  | 'running'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'crashed'
  | 'stopped';

export type StreamTaskKind = 'subprocess' | 'subagent' | 'chat' | 'command' | 'workflow';

export type StreamTaskStatus =
  | 'queued'
  | 'running'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'crashed'
  | 'cancelled';

export type StreamTaskPhase =
  | 'spawn'
  | 'enrich'
  | 'progress'
  | 'output'
  | 'chat'
  | 'complete'
  | 'fail'
  | 'crash';

export interface StreamEnrichmentMeta {
  applied: boolean;
  sourceSeq: number;
  digest: string;
  lessonsCount?: number;
  directivesCount?: number;
  decisionsCount?: number;
  activeAgentsCount?: number;
  activeTaskStreamsCount?: number;
}

export interface StreamAgentMeta {
  id: string;
  name: string;
  role: string;
  kind: StreamAgentKind;
  harness?: string;
  status: StreamAgentStatus;
  parentAgentId?: string;
  rootAgentId?: string;
  taskStreamId?: string;
  parentTaskStreamId?: string;
  pid?: number;
  command?: string;
  cwd?: string;
  exitCode?: number | null;
  signal?: string | null;
}

export interface StreamTaskMeta {
  id: string;
  title: string;
  kind: StreamTaskKind;
  phase: StreamTaskPhase;
  status: StreamTaskStatus;
  agentId?: string;
  agentName?: string;
  agentRole?: string;
  parentTaskStreamId?: string;
  parentAgentId?: string;
  rootTaskStreamId?: string;
  harness?: string;
  command?: string;
  cwd?: string;
  pid?: number;
  durationMs?: number;
  exitCode?: number | null;
  signal?: string | null;
  progressPct?: number;
  streamChannel?: 'stdout' | 'stderr' | 'status' | 'chat';
  excerpt?: string;
  errorSignature?: string;
}

export interface ProjectedAgentRecord {
  id: string;
  name: string;
  role: string;
  kind: StreamAgentKind;
  harness: string;
  status: StreamAgentStatus;
  parentAgentId?: string;
  rootAgentId: string;
  sessionId: string;
  taskStreamId?: string;
  parentTaskStreamId?: string;
  pid?: number;
  command?: string;
  cwd?: string;
  enrichmentDigest?: string;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  eventCount: number;
  lastSeq: number;
  lastSummary: string;
}

export interface ProjectedTaskStreamRecord {
  id: string;
  title: string;
  kind: StreamTaskKind;
  phase: StreamTaskPhase;
  status: StreamTaskStatus;
  agentId: string;
  agentName: string;
  agentRole?: string;
  parentTaskStreamId?: string;
  parentAgentId?: string;
  rootTaskStreamId: string;
  depth: number;
  harness: string;
  sessionId: string;
  command?: string;
  cwd?: string;
  pid?: number;
  enrichment?: StreamEnrichmentMeta;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  signal?: string | null;
  progressPct?: number;
  errorSignature?: string;
  lastSummary: string;
  lastExcerpt?: string;
  eventCount: number;
  firstSeq: number;
  lastSeq: number;
}

export interface IngestedStreamEventView {
  bridgeSeq: number;
  bridgeEventId: string;
  ingestedAt: string;
  repoId: string;
  tenantId: string;
  groupId: string;
  ownerId: string;
  sourceEventId: string;
  sourceSeq: number;
  sourceTimestamp: string;
  type: NumberOneEventType;
  category: StreamEventCategory;
  actor: NumberOneActor;
  harness: string;
  sessionId: string;
  correlationId?: string;
  causationId?: string;
  summary: string;
  tags: string[];
  affectedPaths: string[];
  payloadBytes: number;
  blobCount: number;
  blobBytes: number;
  totalBytes: number;
  sourceHash: string;
  sourcePrevHash: string;
  chainVerified: boolean;
  chainStatus: ChainIntegrityStatus;
  promptTrace?: PromptTraceView;
  agent?: StreamAgentMeta;
  taskStream?: StreamTaskMeta;
  enrichment?: StreamEnrichmentMeta;
  command?: string;
  pid?: number;
  exitCode?: number | null;
  durationMs?: number;
  officerRole?: string;
  kpiScore?: number;
  telemetry?: StreamEventTelemetryDetail;
}

export interface OfficerKpiSnapshot {
  engineering: number | null;
  security: number | null;
  bridge: number | null;
}

export interface StreamMetrics {
  totalEvents: number;
  totalPayloadBytes: number;
  totalBlobBytes: number;
  totalBytes: number;
  lastSourceSeq: number;
  lastSourceEventId: string | null;
  lastSourceHash: string;
  chainIntegrity: ChainIntegrityStatus;
  chainDiscontinuities: number;
  eventsLast1m: number;
  eventsLast5m: number;
  bytesLast1m: number;
  eventsPerMinute: number;
  bytesPerMinute: number;
  growthSeries: GrowthBucket[];
  eventCountsByCategory: Record<StreamEventCategory, number>;
  eventCountsByType: Record<string, number>;
  harnesses: Record<string, { count: number; lastSeenAt: string }>;
  actorKinds: Record<string, number>;
  activeSessionsCount: number;
  lastSessionId: string | null;
  lessonsCount: number;
  decisionsCount: number;
  directivesCount: number;
  openIssuesCount: number;
  crashesCount: number;
  partySessionsCount: number;
  activeAgentsCount: number;
  activeTasksCount: number;
  totalTasksCount: number;
  subprocessesCount: number;
  officerKpis: OfficerKpiSnapshot;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalCacheReadTokens?: number;
  totalTokens?: number;
  tokensPerMinute?: number;
  toolCallsCount?: number;
  topTools?: TopToolCount[];
  linesAdded?: number;
  linesRemoved?: number;
  avgLatencyMs?: number | null;
  p50LatencyMs?: number | null;
  p95LatencyMs?: number | null;
  maxLatencyMs?: number | null;
  healthScore?: number;
  sessions?: StreamSessionSummary[];
  firstActivityAt: string | null;
  lastActivityAt: string | null;
  activityStatus: ActivityStatus;
}

export const ARCHIVED_CATEGORY_SLUG = 'archived';
export const ARCHIVED_CATEGORY_NAME = 'Archived';

export interface PrincipalRecord {
  principalId: string;
  displayName: string;
  kind: 'human' | 'service' | 'system';
  email?: string;
  isAdmin?: boolean;
  passwordHash?: string;
  status?: 'active' | 'deleted';
  createdAt: string;
  updatedAt: string;
}

export type DeviceKeyType = 'ecdsa_p256' | 'secret_key';

export interface DeviceKeyRecord {
  keyId: string;
  principalId: string;
  deviceName: string;
  keyType: DeviceKeyType;
  publicKeySpki?: string;
  keyHash?: string;
  prefix?: string;
  createdAt: string;
  revokedAt?: string;
  active: boolean;
}

export interface ApiTokenRecord {
  tokenId: string;
  principalId: string;
  label: string;
  tokenHash: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  revokedAt?: string;
  active: boolean;
}

export interface TenantRecord {
  tenantId: string;
  slug: string;
  name: string;
  description: string;
  ownerId: string;
  status: EntityStatus;
  mergedIntoTenantId?: string;
  members: Record<string, TenantRole>;
  createdAt: string;
  updatedAt: string;
}

export interface GroupRecord {
  groupId: string;
  tenantId: string;
  slug: string;
  name: string;
  description: string;
  systemCategory?: 'archived';
  status: EntityStatus;
  members: Record<string, GroupRole>;
  createdAt: string;
  updatedAt: string;
}

export function isArchivedSystemGroup(
  group?: Pick<GroupRecord, 'slug' | 'systemCategory'> | null
): boolean {
  if (!group) return false;
  return group.systemCategory === 'archived' || group.slug === ARCHIVED_CATEGORY_SLUG;
}

export interface RepoStreamRecord {
  repoId: string;
  tenantId: string;
  groupId: string;
  ownerId: string;
  slug: string;
  name: string;
  description: string;
  remoteUrl?: string;
  workspaceId?: string;
  defaultBranch: string;
  tags: string[];
  status: EntityStatus;
  mergedIntoRepoId?: string;
  members: Record<string, RepoRole>;
  createdAt: string;
  updatedAt: string;
  ingestedSourceEventIds: string[];
  metrics: StreamMetrics;
  recentEvents: IngestedStreamEventView[];
  agents?: Record<string, ProjectedAgentRecord>;
  taskStreams?: Record<string, ProjectedTaskStreamRecord>;
}

export type AggregationGroupBy = 'tenant' | 'group' | 'owner';

export interface RollupMetrics {
  streamCount: number;
  hotStreamCount: number;
  activeStreamCount: number;
  totalEvents: number;
  totalBytes: number;
  eventsPerMinute: number;
  bytesPerMinute: number;
  verifiedChainCount: number;
  lessonsCount: number;
  directivesCount: number;
  openIssuesCount: number;
  crashesCount: number;
  activeAgentsCount: number;
  activeTasksCount: number;
  totalTasksCount: number;
  subprocessesCount: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalCacheReadTokens?: number;
  totalTokens?: number;
  tokensPerMinute?: number;
  toolCallsCount?: number;
  topTools?: TopToolCount[];
  linesAdded?: number;
  linesRemoved?: number;
  avgLatencyMs?: number | null;
  p95LatencyMs?: number | null;
  topHarnesses: Array<{ harness: string; count: number }>;
  categoryTotals: Record<StreamEventCategory, number>;
  growthSeries: GrowthBucket[];
  lastActivityAt: string | null;
}

export interface RepoStreamSummaryView {
  repoId: string;
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  groupId: string;
  groupName: string;
  groupSlug: string;
  ownerId: string;
  ownerDisplayName: string;
  slug: string;
  name: string;
  description: string;
  remoteUrl?: string;
  workspaceId?: string;
  defaultBranch: string;
  tags: string[];
  status: EntityStatus;
  mergedIntoRepoId?: string;
  members: Record<string, RepoRole>;
  effectiveAuthority: EffectiveRepoAuthority;
  metrics: StreamMetrics;
  recentEvents: IngestedStreamEventView[];
  agents: ProjectedAgentRecord[];
  taskStreams: ProjectedTaskStreamRecord[];
}

export interface EffectiveRepoAuthority {
  canRead: boolean;
  canIngest: boolean;
  canManageRepo: boolean;
  canManageMembers: boolean;
  canTransferOwnership: boolean;
  source: 'system_admin' | 'tenant_owner' | 'group_owner' | 'repo_owner' | 'collaborator' | 'group_reader' | 'repo_reader' | 'none';
  highestRoleLabel: string;
}

export interface AggregatedBucket {
  key: string;
  groupBy: AggregationGroupBy;
  label: string;
  subtitle: string;
  tenantId?: string;
  groupId?: string;
  ownerId?: string;
  roles?: Record<string, string>;
  rollup: RollupMetrics;
  subgroups?: Array<{
    groupId: string;
    name: string;
    slug: string;
    members: Record<string, GroupRole>;
    rollup: RollupMetrics;
    streams: RepoStreamSummaryView[];
  }>;
  streams: RepoStreamSummaryView[];
}

export interface AggregatedView {
  generatedAt: string;
  bridgeSeq: number;
  bridgeHash: string;
  groupBy: AggregationGroupBy;
  totals: RollupMetrics & {
    tenantCount: number;
    groupCount: number;
    ownerCount: number;
  };
  buckets: AggregatedBucket[];
}

export interface AuthenticatedPrincipal {
  principalId: string;
  displayName: string;
  email?: string;
  picture?: string;
  isSystemAdmin: boolean;
  authMethod: 'admin_token' | 'api_token' | 'google_oauth' | 'local_password' | 'device_key' | 'dev_header';
}

export interface JournalBounds {
  earliestEventAt: string | null;
  latestEventAt: string | null;
  totalStreamEvents: number;
}

export interface SseFilter {
  tenantId?: string;
  groupId?: string;
  ownerId?: string;
  repoId?: string;
  groupBy: AggregationGroupBy;
  historyMode?: 'recent' | 'window';
  sinceMs?: number;
  untilMs?: number;
  maxHistoryEvents?: number;
  compact?: boolean;
}
