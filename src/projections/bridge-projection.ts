import { GENESIS_HASH, sha256Hex } from '../core/hash.js';
import { SanitizedPrincipalRecord, sanitizePrincipal } from '../core/password.js';
import { isSafeRecordKey } from '../core/redactor.js';
import {
  ActivityStatus,
  AggregatedBucket,
  AggregatedView,
  AggregationGroupBy,
  ApiTokenRecord,
  AuthenticatedPrincipal,
  BridgeEvent,
  ChainIntegrityStatus,
  DeviceKeyRecord,
  DeviceKeyType,
  GroupRecord,
  GroupRole,
  GrowthBucket,
  IngestedStreamEventView,
  isArchivedSystemGroup,
  JournalBounds,
  NumberOneActor,
  NumberOneEventType,
  NumberOneStreamEvent,
  PrincipalRecord,
  PromptTraceView,
  RepoRole,
  RepoStreamRecord,
  RepoStreamSummaryView,
  RollupMetrics,
  STREAM_EVENT_CATEGORIES,
  StreamAgentMeta,
  StreamEnrichmentMeta,
  StreamEventCategory,
  StreamEventTelemetryDetail,
  StreamMetrics,
  StreamSessionSummary,
  StreamTaskMeta,
  TenantRecord,
  TenantRole,
  TopToolCount
} from '../core/types.js';
import { canReadGroup, canReadRepo, canReadTenant, evaluateRepoAuthority, RbacReadState } from '../domain/rbac.js';

const MAX_RECENT_EVENTS_PER_REPO = 250;
const MAX_SNAPSHOT_RECENT_EVENTS = 60;
const MAX_AGENTS_PER_REPO = 100;
const MAX_TASK_STREAMS_PER_REPO = 150;
const MAX_SESSIONS_PER_REPO_TRACKED = 64;
const MAX_SESSIONS_PER_REPO_VIEW = 30;
const MAX_LATENCY_SAMPLES_PER_REPO = 200;
const MAX_INGESTED_IDS_SNAPSHOT = 50_000;
const MAX_PENDING_CHAIN_LINKS = 50_000;
export const PROJECTION_SCHEMA_VERSION = 3;
const BUCKET_WINDOW_MS = 4_000; // 4s high-resolution buckets for responsive telemetry sparklines
const BUCKET_COUNT = 60; // 4-minute rolling high-res window (60 x 4s)
const SLIDING_SAMPLE_MAX_AGE_MS = 5 * 60_000; // 5 minutes for 1m/5m velocity

function isTerminalAgentStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'crashed' || status === 'stopped';
}

function isTerminalTaskStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'crashed' || status === 'cancelled';
}

function trimBoundedMap<T extends { status: string; updatedAt: string }>(
  map: Record<string, T>,
  maxEntries: number,
  isTerminal: (status: string) => boolean
): void {
  const keys = Object.keys(map);
  if (keys.length <= maxEntries) return;
  const excess = keys.length - maxEntries;
  const ranked = keys
    .map((k) => ({ key: k, rec: map[k]! }))
    .sort((a, b) => {
      const termDiff = Number(isTerminal(b.rec.status)) - Number(isTerminal(a.rec.status));
      if (termDiff !== 0) return termDiff;
      return a.rec.updatedAt.localeCompare(b.rec.updatedAt);
    });
  for (let i = 0; i < excess; i++) {
    delete map[ranked[i]!.key];
  }
}

interface SlidingSample {
  tsMs: number;
  bytes: number;
  tokens: number;
}

interface HighResBucketData {
  events: number;
  bytes: number;
  tokens: number;
  latencySumMs: number;
  latencyCount: number;
  toolCalls: number;
  errors: number;
}

interface InternalSessionRecord {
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
}

export interface SourceChainLink {
  sourceEventId: string;
  hash: string;
  prevHash: string;
  hashValid: boolean;
}

export interface SerializedRepoChainState {
  verifiedContiguousSeq: number;
  verifiedTipHash: string;
  hasHashMismatch: boolean;
  hasSeqConflict: boolean;
  pendingOverflow: boolean;
  pendingChain: Array<[number, SourceChainLink]>;
}

interface InternalRepoTracking {
  ingestedIds: Set<string>;
  sessionIds: Set<string>;
  openIssueIds: Set<string>;
  samples: SlidingSample[];
  bucketMap: Map<number, HighResBucketData>;
  latencySamplesMs: number[];
  toolCounts: Map<string, number>;
  sessions: Map<string, InternalSessionRecord>;
  verifiedContiguousSeq: number;
  verifiedTipHash: string;
  pendingChainBySeq: Map<number, SourceChainLink>;
  hasHashMismatch: boolean;
  hasSeqConflict: boolean;
  pendingOverflow: boolean;
}

function computeQuantileSorted(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return Math.round(sorted[idx]!);
}

function extractEventLatencyMs(view: IngestedStreamEventView): number | null {
  const explicitCandidates = [
    view.durationMs,
    view.promptTrace?.latencyMs,
    view.telemetry?.latencyMs
  ];
  for (const c of explicitCandidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c >= 0) {
      return Math.round(c);
    }
  }
  // Only count ingestLatencyMs when <= 15s (live streaming latency, not offline backfill sync age)
  const ingestLat = view.telemetry?.ingestLatencyMs;
  if (typeof ingestLat === 'number' && Number.isFinite(ingestLat) && ingestLat >= 0 && ingestLat <= 15_000) {
    return Math.round(ingestLat);
  }
  return null;
}

function isErrorStreamEvent(view: IngestedStreamEventView): boolean {
  return (
    view.type === 'exec.failed' ||
    view.type === 'exec.crashed' ||
    view.type === 'attempt.failed' ||
    !view.chainVerified
  );
}

function computeStreamHealthScore(m: StreamMetrics, p95LatencyMs: number | null): number {
  let score = 100;
  if (m.chainIntegrity === 'hash_mismatch') score -= 45;
  else if (m.chainIntegrity === 'gap_detected') score -= 22;
  score -= Math.min(25, m.crashesCount * 8);
  score -= Math.min(15, m.openIssuesCount * 3);
  if (p95LatencyMs !== null) {
    if (p95LatencyMs > 1500) score -= 20;
    else if (p95LatencyMs > 500) score -= 10;
    else if (p95LatencyMs > 250) score -= 4;
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}

function createEmptyCategoryCounts(): Record<StreamEventCategory, number> {
  return {
    workspace: 0,
    filesystem: 0,
    git: 0,
    execution: 0,
    chat: 0,
    issues: 0,
    memory: 0,
    authority: 0,
    crew: 0,
    kpi: 0,
    sync: 0
  };
}

export function createEmptyStreamMetrics(): StreamMetrics {
  return {
    totalEvents: 0,
    totalPayloadBytes: 0,
    totalBlobBytes: 0,
    totalBytes: 0,
    lastSourceSeq: 0,
    lastSourceEventId: null,
    lastSourceHash: GENESIS_HASH,
    chainIntegrity: 'empty',
    chainDiscontinuities: 0,
    eventsLast1m: 0,
    eventsLast5m: 0,
    bytesLast1m: 0,
    eventsPerMinute: 0,
    bytesPerMinute: 0,
    growthSeries: [],
    eventCountsByCategory: createEmptyCategoryCounts(),
    eventCountsByType: {},
    harnesses: {},
    actorKinds: {},
    activeSessionsCount: 0,
    lastSessionId: null,
    lessonsCount: 0,
    decisionsCount: 0,
    directivesCount: 0,
    openIssuesCount: 0,
    crashesCount: 0,
    partySessionsCount: 0,
    activeAgentsCount: 0,
    activeTasksCount: 0,
    totalTasksCount: 0,
    subprocessesCount: 0,
    officerKpis: {
      engineering: null,
      security: null,
      bridge: null
    },
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalTokens: 0,
    tokensPerMinute: 0,
    toolCallsCount: 0,
    topTools: [],
    linesAdded: 0,
    linesRemoved: 0,
    avgLatencyMs: null,
    p50LatencyMs: null,
    p95LatencyMs: null,
    maxLatencyMs: null,
    healthScore: 100,
    sessions: [],
    firstActivityAt: null,
    lastActivityAt: null,
    activityStatus: 'dormant'
  };
}

function computeActivityStatus(lastActivityAt: string | null, nowMs: number): ActivityStatus {
  if (!lastActivityAt) return 'dormant';
  const ts = Date.parse(lastActivityAt);
  if (!Number.isFinite(ts)) return 'dormant';
  const ageMs = Math.max(0, nowMs - ts);
  if (ageMs <= 30_000) return 'hot';
  if (ageMs <= 5 * 60_000) return 'active';
  if (ageMs <= 60 * 60_000) return 'idle';
  return 'dormant';
}

function buildGrowthSeries(
  bucketMap: Map<number, HighResBucketData>,
  nowMs: number
): GrowthBucket[] {
  const currentBucket = Math.floor(nowMs / BUCKET_WINDOW_MS) * BUCKET_WINDOW_MS;
  const startBucket = currentBucket - (BUCKET_COUNT - 1) * BUCKET_WINDOW_MS;
  const series: GrowthBucket[] = [];

  for (let i = 0; i < BUCKET_COUNT; i++) {
    const bMs = startBucket + i * BUCKET_WINDOW_MS;
    const hit = bucketMap.get(bMs);
    series.push({
      bucketStartMs: bMs,
      bucketIso: new Date(bMs).toISOString(),
      events: hit?.events ?? 0,
      bytes: hit?.bytes ?? 0,
      tokens: hit?.tokens ?? 0,
      avgLatencyMs: hit && hit.latencyCount > 0 ? Math.round(hit.latencySumMs / hit.latencyCount) : 0,
      toolCalls: hit?.toolCalls ?? 0,
      errors: hit?.errors ?? 0
    });
  }

  return series;
}

function mergeGrowthSeries(streams: RepoStreamSummaryView[], nowMs: number): GrowthBucket[] {
  const currentBucket = Math.floor(nowMs / BUCKET_WINDOW_MS) * BUCKET_WINDOW_MS;
  const startBucket = currentBucket - (BUCKET_COUNT - 1) * BUCKET_WINDOW_MS;
  const merged = new Map<number, HighResBucketData>();

  for (const s of streams) {
    for (const b of s.metrics.growthSeries) {
      const existing = merged.get(b.bucketStartMs) ?? {
        events: 0,
        bytes: 0,
        tokens: 0,
        latencySumMs: 0,
        latencyCount: 0,
        toolCalls: 0,
        errors: 0
      };
      existing.events += b.events;
      existing.bytes += b.bytes;
      existing.tokens += b.tokens ?? 0;
      if (b.avgLatencyMs && b.avgLatencyMs > 0) {
        existing.latencySumMs += b.avgLatencyMs * Math.max(1, b.events);
        existing.latencyCount += Math.max(1, b.events);
      }
      existing.toolCalls += b.toolCalls ?? 0;
      existing.errors += b.errors ?? 0;
      merged.set(b.bucketStartMs, existing);
    }
  }

  const out: GrowthBucket[] = [];
  for (let i = 0; i < BUCKET_COUNT; i++) {
    const bMs = startBucket + i * BUCKET_WINDOW_MS;
    const hit = merged.get(bMs);
    out.push({
      bucketStartMs: bMs,
      bucketIso: new Date(bMs).toISOString(),
      events: hit?.events ?? 0,
      bytes: hit?.bytes ?? 0,
      tokens: hit?.tokens ?? 0,
      avgLatencyMs: hit && hit.latencyCount > 0 ? Math.round(hit.latencySumMs / hit.latencyCount) : 0,
      toolCalls: hit?.toolCalls ?? 0,
      errors: hit?.errors ?? 0
    });
  }
  return out;
}

function computeRollup(streams: RepoStreamSummaryView[], nowMs: number): RollupMetrics {
  const categoryTotals = createEmptyCategoryCounts();
  const harnessCounts = new Map<string, number>();
  const toolCounts = new Map<string, number>();

  let hotStreamCount = 0;
  let activeStreamCount = 0;
  let totalEvents = 0;
  let totalBytes = 0;
  let eventsPerMinute = 0;
  let bytesPerMinute = 0;
  let verifiedChainCount = 0;
  let lessonsCount = 0;
  let directivesCount = 0;
  let openIssuesCount = 0;
  let crashesCount = 0;
  let activeAgentsCount = 0;
  let activeTasksCount = 0;
  let totalTasksCount = 0;
  let subprocessesCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalTokens = 0;
  let tokensPerMinute = 0;
  let toolCallsCount = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  const avgLatencies: number[] = [];
  const p95Latencies: number[] = [];
  let lastActivityAt: string | null = null;

  for (const s of streams) {
    const m = s.metrics;
    if (m.activityStatus === 'hot') hotStreamCount++;
    if (m.activityStatus === 'hot' || m.activityStatus === 'active') activeStreamCount++;
    totalEvents += m.totalEvents;
    totalBytes += m.totalBytes;
    eventsPerMinute += m.eventsPerMinute;
    bytesPerMinute += m.bytesPerMinute;
    if (m.chainIntegrity === 'verified' || m.chainIntegrity === 'empty') {
      verifiedChainCount++;
    }
    lessonsCount += m.lessonsCount;
    directivesCount += m.directivesCount;
    openIssuesCount += m.openIssuesCount;
    crashesCount += m.crashesCount;
    activeAgentsCount += m.activeAgentsCount ?? 0;
    activeTasksCount += m.activeTasksCount ?? 0;
    totalTasksCount += m.totalTasksCount ?? 0;
    subprocessesCount += m.subprocessesCount ?? 0;
    totalInputTokens += m.totalInputTokens ?? 0;
    totalOutputTokens += m.totalOutputTokens ?? 0;
    totalCacheReadTokens += m.totalCacheReadTokens ?? 0;
    totalTokens += m.totalTokens ?? 0;
    tokensPerMinute += m.tokensPerMinute ?? 0;
    toolCallsCount += m.toolCallsCount ?? 0;
    linesAdded += m.linesAdded ?? 0;
    linesRemoved += m.linesRemoved ?? 0;
    if (typeof m.avgLatencyMs === 'number' && Number.isFinite(m.avgLatencyMs)) {
      avgLatencies.push(m.avgLatencyMs);
    }
    if (typeof m.p95LatencyMs === 'number' && Number.isFinite(m.p95LatencyMs)) {
      p95Latencies.push(m.p95LatencyMs);
    }

    for (const cat of STREAM_EVENT_CATEGORIES) {
      categoryTotals[cat] += m.eventCountsByCategory[cat] ?? 0;
    }

    for (const [h, info] of Object.entries(m.harnesses)) {
      harnessCounts.set(h, (harnessCounts.get(h) ?? 0) + info.count);
    }

    for (const tc of m.topTools ?? []) {
      toolCounts.set(tc.name, (toolCounts.get(tc.name) ?? 0) + tc.count);
    }

    if (m.lastActivityAt && (!lastActivityAt || m.lastActivityAt > lastActivityAt)) {
      lastActivityAt = m.lastActivityAt;
    }
  }

  const topHarnesses = Array.from(harnessCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([harness, count]) => ({ harness, count }));

  const topTools: TopToolCount[] = Array.from(toolCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, count]) => ({ name, count }));

  const avgLatencyMs =
    avgLatencies.length > 0
      ? Math.round(avgLatencies.reduce((acc, v) => acc + v, 0) / avgLatencies.length)
      : null;
  p95Latencies.sort((a, b) => a - b);
  const p95LatencyMs = computeQuantileSorted(p95Latencies, 0.95);

  return {
    streamCount: streams.length,
    hotStreamCount,
    activeStreamCount,
    totalEvents,
    totalBytes,
    eventsPerMinute: Math.round(eventsPerMinute * 100) / 100,
    bytesPerMinute: Math.round(bytesPerMinute),
    verifiedChainCount,
    lessonsCount,
    directivesCount,
    openIssuesCount,
    crashesCount,
    activeAgentsCount,
    activeTasksCount,
    totalTasksCount,
    subprocessesCount,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalTokens,
    tokensPerMinute: Math.round(tokensPerMinute),
    toolCallsCount,
    topTools,
    linesAdded,
    linesRemoved,
    avgLatencyMs,
    p95LatencyMs,
    topHarnesses,
    categoryTotals,
    growthSeries: mergeGrowthSeries(streams, nowMs),
    lastActivityAt
  };
}

export interface SerializedBridgeProjection {
  projectionSchemaVersion?: number;
  lastSeq: number;
  lastHash: string;
  principals: Record<string, PrincipalRecord>;
  tokens: Record<string, ApiTokenRecord>;
  deviceKeys?: Record<string, DeviceKeyRecord>;
  tenants: Record<string, TenantRecord>;
  groups: Record<string, GroupRecord>;
  repos: Record<string, RepoStreamRecord>;
  repoChainStates?: Record<string, SerializedRepoChainState>;
}

/**
 * Deterministic, incrementally updated CQRS Read Model for Number One Bridge.
 * Every field is derived purely from applying ordered `BridgeEvent`s — zero mutable
 * out-of-band state. Can be completely deleted and rebuilt from the event journal at any time.
 */
export class BridgeProjection implements RbacReadState {
  public lastSeq = 0;
  public lastHash = GENESIS_HASH;
  public principals: Record<string, PrincipalRecord> = {};
  public tokens: Record<string, ApiTokenRecord> = {};
  public deviceKeys: Record<string, DeviceKeyRecord> = {};
  public tenants: Record<string, TenantRecord> = {};
  public groups: Record<string, GroupRecord> = {};
  public repos: Record<string, RepoStreamRecord> = {};

  private readonly tokensByHash = new Map<string, ApiTokenRecord>();
  private readonly deviceKeysByHash = new Map<string, DeviceKeyRecord>();
  private readonly repoTracking = new Map<string, InternalRepoTracking>();

  public reset(): void {
    this.lastSeq = 0;
    this.lastHash = GENESIS_HASH;
    this.principals = {};
    this.tokens = {};
    this.deviceKeys = {};
    this.tenants = {};
    this.groups = {};
    this.repos = {};
    this.tokensByHash.clear();
    this.deviceKeysByHash.clear();
    this.repoTracking.clear();
  }

  public toSnapshot(): SerializedBridgeProjection {
    const reposCopy: Record<string, RepoStreamRecord> = {};
    const repoChainStates: Record<string, SerializedRepoChainState> = {};
    for (const [id, repo] of Object.entries(this.repos)) {
      const tracking = this.repoTracking.get(id);
      const ids = tracking
        ? Array.from(tracking.ingestedIds).slice(-MAX_INGESTED_IDS_SNAPSHOT)
        : repo.ingestedSourceEventIds;
      reposCopy[id] = {
        ...repo,
        ingestedSourceEventIds: ids
      };
      if (tracking && isSafeRecordKey(id)) {
        repoChainStates[id] = {
          verifiedContiguousSeq: tracking.verifiedContiguousSeq,
          verifiedTipHash: tracking.verifiedTipHash,
          hasHashMismatch: tracking.hasHashMismatch,
          hasSeqConflict: tracking.hasSeqConflict,
          pendingOverflow: tracking.pendingOverflow,
          pendingChain: Array.from(tracking.pendingChainBySeq.entries())
        };
      }
    }

    return {
      projectionSchemaVersion: PROJECTION_SCHEMA_VERSION,
      lastSeq: this.lastSeq,
      lastHash: this.lastHash,
      principals: structuredClone(this.principals),
      tokens: structuredClone(this.tokens),
      deviceKeys: structuredClone(this.deviceKeys),
      tenants: structuredClone(this.tenants),
      groups: structuredClone(this.groups),
      repos: structuredClone(reposCopy),
      repoChainStates: structuredClone(repoChainStates)
    };
  }

  public loadFromSnapshot(snap: SerializedBridgeProjection): void {
    this.reset();
    this.lastSeq = snap.lastSeq;
    this.lastHash = snap.lastHash;
    this.principals = structuredClone(snap.principals);
    this.tokens = structuredClone(snap.tokens);
    this.deviceKeys = structuredClone(snap.deviceKeys ?? {});
    this.tenants = structuredClone(snap.tenants);
    this.groups = structuredClone(snap.groups);
    this.repos = structuredClone(snap.repos);

    for (const token of Object.values(this.tokens)) {
      if (token.active) {
        this.tokensByHash.set(token.tokenHash, token);
      }
    }
    for (const dk of Object.values(this.deviceKeys)) {
      if (dk.active && dk.keyHash) {
        this.deviceKeysByHash.set(dk.keyHash, dk);
      }
    }

    for (const repo of Object.values(this.repos)) {
      if (!repo.agents) repo.agents = {};
      if (!repo.taskStreams) repo.taskStreams = {};
      repo.metrics.activeAgentsCount = repo.metrics.activeAgentsCount ?? 0;
      repo.metrics.activeTasksCount = repo.metrics.activeTasksCount ?? 0;
      repo.metrics.totalTasksCount = repo.metrics.totalTasksCount ?? 0;
      repo.metrics.subprocessesCount = repo.metrics.subprocessesCount ?? 0;

      const tracking = this.getOrCreateTracking(repo.repoId);
      const savedChain =
        snap.repoChainStates &&
        isSafeRecordKey(repo.repoId) &&
        Object.prototype.hasOwnProperty.call(snap.repoChainStates, repo.repoId)
          ? snap.repoChainStates[repo.repoId]
          : undefined;
      if (savedChain) {
        tracking.verifiedContiguousSeq = savedChain.verifiedContiguousSeq;
        tracking.verifiedTipHash = savedChain.verifiedTipHash;
        tracking.hasHashMismatch = savedChain.hasHashMismatch;
        tracking.hasSeqConflict = savedChain.hasSeqConflict;
        tracking.pendingOverflow = savedChain.pendingOverflow;
        tracking.pendingChainBySeq.clear();
        for (const [seq, link] of savedChain.pendingChain) {
          tracking.pendingChainBySeq.set(seq, { ...link });
        }
      }
      for (const sourceId of repo.ingestedSourceEventIds) {
        tracking.ingestedIds.add(sourceId);
      }
      for (const ev of repo.recentEvents) {
        tracking.sessionIds.add(ev.sessionId);
        const evTokens = ev.telemetry?.totalTokens ?? ((ev.telemetry?.inputTokens ?? 0) + (ev.telemetry?.outputTokens ?? 0));
        const evLat = extractEventLatencyMs(ev);
        if (evLat !== null) {
          tracking.latencySamplesMs.push(evLat);
          if (tracking.latencySamplesMs.length > MAX_LATENCY_SAMPLES_PER_REPO) {
            tracking.latencySamplesMs.shift();
          }
        }
        for (const tc of ev.telemetry?.toolCalls ?? []) {
          tracking.toolCounts.set(tc.name, (tracking.toolCounts.get(tc.name) ?? 0) + 1);
        }
        this.recordSessionEvent(tracking, ev, evTokens);
        const tsMs = Date.parse(ev.ingestedAt);
        if (Number.isFinite(tsMs)) {
          tracking.samples.push({ tsMs, bytes: ev.totalBytes, tokens: evTokens });
          const bMs = Math.floor(tsMs / BUCKET_WINDOW_MS) * BUCKET_WINDOW_MS;
          const b = tracking.bucketMap.get(bMs) ?? {
            events: 0,
            bytes: 0,
            tokens: 0,
            latencySumMs: 0,
            latencyCount: 0,
            toolCalls: 0,
            errors: 0
          };
          b.events += 1;
          b.bytes += ev.totalBytes;
          b.tokens += evTokens;
          if (evLat !== null) {
            b.latencySumMs += evLat;
            b.latencyCount += 1;
          }
          b.toolCalls += ev.telemetry?.toolCallCount ?? ev.telemetry?.toolCalls?.length ?? 0;
          if (isErrorStreamEvent(ev)) b.errors += 1;
          tracking.bucketMap.set(bMs, b);
        }
      }
      tracking.samples.sort((a, b) => a.tsMs - b.tsMs);
      for (const tt of repo.metrics.topTools ?? []) {
        if (!tracking.toolCounts.has(tt.name)) {
          tracking.toolCounts.set(tt.name, tt.count);
        }
      }
    }
  }

  public findActiveTokenByHash(tokenHash: string): ApiTokenRecord | null {
    const token = this.tokensByHash.get(tokenHash);
    if (!token || !token.active) return null;
    return token;
  }

  public hasIngestedSourceEvent(repoId: string, sourceEventId: string): boolean {
    return this.repoTracking.get(repoId)?.ingestedIds.has(sourceEventId) ?? false;
  }

  public canBackfillSourceEvent(
    repoId: string,
    sourceEvent: Pick<NumberOneStreamEvent, 'seq' | 'hash' | 'prevHash'>,
    batchLinks?: ReadonlyMap<number, Pick<SourceChainLink, 'hash' | 'prevHash' | 'hashValid'>>
  ): boolean {
    const tracking = this.repoTracking.get(repoId);
    const repo = this.repos[repoId];
    if (!tracking || !repo) return false;
    if (tracking.hasHashMismatch || tracking.hasSeqConflict || tracking.pendingOverflow) return false;
    const seq = sourceEvent.seq;
    if (!Number.isSafeInteger(seq) || seq <= 0 || seq >= repo.metrics.lastSourceSeq) return false;
    if (seq <= tracking.verifiedContiguousSeq) return false;
    if (tracking.pendingChainBySeq.has(seq)) return false;

    let prevOk = false;
    if (seq === 1) {
      prevOk = sourceEvent.prevHash === GENESIS_HASH;
    } else if (seq - 1 === tracking.verifiedContiguousSeq) {
      prevOk = sourceEvent.prevHash === tracking.verifiedTipHash;
    } else {
      const prevLink = tracking.pendingChainBySeq.get(seq - 1) ?? batchLinks?.get(seq - 1);
      prevOk = Boolean(prevLink && prevLink.hashValid && sourceEvent.prevHash === prevLink.hash);
    }
    if (!prevOk) return false;

    const nextLink = tracking.pendingChainBySeq.get(seq + 1) ?? batchLinks?.get(seq + 1);
    return Boolean(nextLink && nextLink.hashValid && nextLink.prevHash === sourceEvent.hash);
  }

  public getPrincipalDisplayName(principalId: string): string {
    return this.principals[principalId]?.displayName ?? principalId;
  }

  public applyEvent(event: BridgeEvent): void {
    if (event.globalSeq <= this.lastSeq) return;
    this.lastSeq = event.globalSeq;
    this.lastHash = event.hash;

    const p = event.payload;
    switch (event.type) {
      case 'principal.registered': {
        const principalId = String(p.principalId ?? '');
        if (!isSafeRecordKey(principalId)) return;
        const existing = this.principals[principalId];
        this.principals[principalId] = {
          principalId,
          displayName: String(p.displayName ?? existing?.displayName ?? principalId),
          kind: (p.kind as PrincipalRecord['kind']) ?? existing?.kind ?? 'human',
          email: typeof p.email === 'string' ? p.email : existing?.email,
          isAdmin: typeof p.isAdmin === 'boolean' ? p.isAdmin : existing?.isAdmin,
          ...(existing?.passwordHash ? { passwordHash: existing.passwordHash } : {}),
          status: 'active',
          createdAt: existing?.createdAt ?? event.timestamp,
          updatedAt: event.timestamp
        };
        break;
      }

      case 'principal.updated': {
        const principalId = String(p.principalId ?? '');
        if (
          !isSafeRecordKey(principalId) ||
          principalId === '__proto__' ||
          principalId === 'constructor' ||
          principalId === 'prototype' ||
          !Object.prototype.hasOwnProperty.call(this.principals, principalId)
        ) {
          return;
        }
        const existing = this.principals[principalId];
        if (!existing) return;
        if (typeof p.displayName === 'string') existing.displayName = p.displayName;
        if (p.kind === 'human' || p.kind === 'service' || p.kind === 'system') {
          existing.kind = p.kind;
        }
        if (p.email === null) {
          delete existing.email;
        } else if (typeof p.email === 'string') {
          existing.email = p.email;
        }
        if (typeof p.isAdmin === 'boolean') {
          existing.isAdmin = p.isAdmin;
        }
        existing.updatedAt = event.timestamp;
        break;
      }

      case 'principal.deleted': {
        const principalId = String(p.principalId ?? '');
        if (
          !isSafeRecordKey(principalId) ||
          principalId === '__proto__' ||
          principalId === 'constructor' ||
          principalId === 'prototype' ||
          !Object.prototype.hasOwnProperty.call(this.principals, principalId)
        ) {
          return;
        }
        const existing = this.principals[principalId];
        if (!existing) return;
        existing.status = 'deleted';
        existing.isAdmin = false;
        delete existing.passwordHash;
        existing.updatedAt = event.timestamp;
        break;
      }

      case 'principal.password.set': {
        const principalId = String(p.principalId ?? '');
        const passwordHash = typeof p.passwordHash === 'string' ? p.passwordHash : '';
        if (
          !isSafeRecordKey(principalId) ||
          principalId === '__proto__' ||
          principalId === 'constructor' ||
          principalId === 'prototype' ||
          !passwordHash ||
          !Object.prototype.hasOwnProperty.call(this.principals, principalId)
        ) {
          return;
        }
        const existing = this.principals[principalId];
        if (!existing) return;
        existing.passwordHash = passwordHash;
        existing.updatedAt = event.timestamp;
        break;
      }

      case 'principal.token.issued': {
        const tokenId = String(p.tokenId ?? '');
        const principalId = String(p.principalId ?? '');
        const tokenHash = String(p.tokenHash ?? '');
        if (!isSafeRecordKey(tokenId) || !tokenHash) return;
        const record: ApiTokenRecord = {
          tokenId,
          principalId,
          label: String(p.label ?? 'default'),
          tokenHash,
          prefix: String(p.prefix ?? 'n1b_'),
          scopes: Array.isArray(p.scopes) ? p.scopes.map(String) : ['*'],
          createdAt: event.timestamp,
          active: true
        };
        this.tokens[tokenId] = record;
        this.tokensByHash.set(tokenHash, record);
        break;
      }

      case 'principal.token.revoked': {
        const tokenId = String(p.tokenId ?? '');
        const existing = this.tokens[tokenId];
        if (!existing) return;
        existing.active = false;
        existing.revokedAt = event.timestamp;
        this.tokensByHash.delete(existing.tokenHash);
        break;
      }

      case 'device.key.registered': {
        const keyId = String(p.keyId ?? '');
        const principalId = String(p.principalId ?? '');
        const keyType = (p.keyType === 'secret_key' ? 'secret_key' : 'ecdsa_p256') as DeviceKeyType;
        if (!isSafeRecordKey(keyId) || !isSafeRecordKey(principalId)) return;
        const record: DeviceKeyRecord = {
          keyId,
          principalId,
          deviceName: String(p.deviceName ?? 'Trusted Device'),
          keyType,
          ...(typeof p.publicKeySpki === 'string' ? { publicKeySpki: p.publicKeySpki } : {}),
          ...(typeof p.keyHash === 'string' ? { keyHash: p.keyHash } : {}),
          ...(typeof p.prefix === 'string' ? { prefix: p.prefix } : {}),
          createdAt: event.timestamp,
          active: true
        };
        this.deviceKeys[keyId] = record;
        if (record.keyHash) {
          this.deviceKeysByHash.set(record.keyHash, record);
        }
        break;
      }

      case 'device.key.revoked': {
        const keyId = String(p.keyId ?? '');
        const existing = this.deviceKeys[keyId];
        if (!existing) return;
        existing.active = false;
        existing.revokedAt = event.timestamp;
        if (existing.keyHash) {
          this.deviceKeysByHash.delete(existing.keyHash);
        }
        break;
      }

      case 'tenant.created': {
        const tenantId = String(event.tenantId ?? p.tenantId ?? '');
        const ownerId = String(p.ownerId ?? event.actorId);
        if (!isSafeRecordKey(tenantId)) return;
        this.ensurePrincipalPlaceholder(ownerId, event.timestamp);
        this.tenants[tenantId] = {
          tenantId,
          slug: String(p.slug ?? tenantId),
          name: String(p.name ?? tenantId),
          description: String(p.description ?? ''),
          ownerId,
          status: 'active',
          members: { [ownerId]: 'owner' },
          createdAt: event.timestamp,
          updatedAt: event.timestamp
        };
        break;
      }

      case 'tenant.updated': {
        const tenantId = String(event.tenantId ?? p.tenantId ?? '');
        const t = this.tenants[tenantId];
        if (!t) return;
        if (typeof p.name === 'string') t.name = p.name;
        if (typeof p.description === 'string') t.description = p.description;
        t.updatedAt = event.timestamp;
        break;
      }

      case 'tenant.merged': {
        const sourceTenantId = String(p.sourceTenantId ?? '');
        const targetTenantId = String(p.targetTenantId ?? event.tenantId ?? '');
        const source = this.tenants[sourceTenantId];
        const target = this.tenants[targetTenantId];
        if (source) {
          source.status = 'archived';
          if (targetTenantId) {
            source.mergedIntoTenantId = targetTenantId;
          }
          source.updatedAt = event.timestamp;
        }
        if (target) {
          target.updatedAt = event.timestamp;
        }
        break;
      }

      case 'tenant.archived': {
        const tenantId = String(event.tenantId ?? p.tenantId ?? '');
        const t = this.tenants[tenantId];
        if (!t) return;
        t.status = 'archived';
        t.updatedAt = event.timestamp;
        break;
      }

      case 'tenant.role.granted': {
        const tenantId = String(event.tenantId ?? p.tenantId ?? '');
        const principalId = String(p.principalId ?? '');
        const role = p.role as TenantRole;
        const t = this.tenants[tenantId];
        if (!t || !isSafeRecordKey(principalId)) return;
        this.ensurePrincipalPlaceholder(principalId, event.timestamp);
        t.members[principalId] = role;
        t.updatedAt = event.timestamp;
        break;
      }

      case 'tenant.role.revoked': {
        const tenantId = String(event.tenantId ?? p.tenantId ?? '');
        const principalId = String(p.principalId ?? '');
        const t = this.tenants[tenantId];
        if (!t || !isSafeRecordKey(principalId)) return;
        delete t.members[principalId];
        t.updatedAt = event.timestamp;
        break;
      }

      case 'group.created': {
        const groupId = String(event.groupId ?? p.groupId ?? '');
        const tenantId = String(event.tenantId ?? p.tenantId ?? '');
        const ownerId = String(p.ownerId ?? event.actorId);
        if (!isSafeRecordKey(groupId) || !this.tenants[tenantId]) return;
        this.ensurePrincipalPlaceholder(ownerId, event.timestamp);
        const slug = String(p.slug ?? groupId);
        const isArchivedSys = p.systemCategory === 'archived' || slug === 'archived';
        this.groups[groupId] = {
          groupId,
          tenantId,
          slug,
          name: String(p.name ?? groupId),
          description: String(p.description ?? ''),
          ...(isArchivedSys ? { systemCategory: 'archived' as const } : {}),
          status: 'active',
          members: { [ownerId]: 'group_owner' },
          createdAt: event.timestamp,
          updatedAt: event.timestamp
        };
        break;
      }

      case 'group.updated': {
        const groupId = String(event.groupId ?? p.groupId ?? '');
        const g = this.groups[groupId];
        if (!g) return;
        if (typeof p.name === 'string') g.name = p.name;
        if (typeof p.description === 'string') g.description = p.description;
        g.updatedAt = event.timestamp;
        break;
      }

      case 'group.archived': {
        const groupId = String(event.groupId ?? p.groupId ?? '');
        const g = this.groups[groupId];
        if (!g) return;
        g.status = 'archived';
        g.updatedAt = event.timestamp;
        break;
      }

      case 'group.role.granted': {
        const groupId = String(event.groupId ?? p.groupId ?? '');
        const principalId = String(p.principalId ?? '');
        const role = p.role as GroupRole;
        const g = this.groups[groupId];
        if (!g || !isSafeRecordKey(principalId)) return;
        this.ensurePrincipalPlaceholder(principalId, event.timestamp);
        g.members[principalId] = role;
        g.updatedAt = event.timestamp;
        break;
      }

      case 'group.role.revoked': {
        const groupId = String(event.groupId ?? p.groupId ?? '');
        const principalId = String(p.principalId ?? '');
        const g = this.groups[groupId];
        if (!g || !isSafeRecordKey(principalId)) return;
        delete g.members[principalId];
        g.updatedAt = event.timestamp;
        break;
      }

      case 'repo.registered': {
        const repoId = String(event.repoId ?? p.repoId ?? '');
        const tenantId = String(event.tenantId ?? p.tenantId ?? '');
        const groupId = String(event.groupId ?? p.groupId ?? '');
        const ownerId = String(event.ownerId ?? p.ownerId ?? event.actorId);
        if (!isSafeRecordKey(repoId) || !this.tenants[tenantId] || !this.groups[groupId]) return;
        this.ensurePrincipalPlaceholder(ownerId, event.timestamp);
        this.repos[repoId] = {
          repoId,
          tenantId,
          groupId,
          ownerId,
          slug: String(p.slug ?? repoId),
          name: String(p.name ?? repoId),
          description: String(p.description ?? ''),
          remoteUrl: typeof p.remoteUrl === 'string' ? p.remoteUrl : undefined,
          workspaceId: typeof p.workspaceId === 'string' ? p.workspaceId : undefined,
          defaultBranch: String(p.defaultBranch ?? 'main'),
          tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
          status: 'active',
          members: { [ownerId]: 'owner' },
          createdAt: event.timestamp,
          updatedAt: event.timestamp,
          ingestedSourceEventIds: [],
          metrics: createEmptyStreamMetrics(),
          recentEvents: [],
          agents: {},
          taskStreams: {}
        };
        this.getOrCreateTracking(repoId);
        break;
      }

      case 'repo.updated': {
        const repoId = String(event.repoId ?? p.repoId ?? '');
        const r = this.repos[repoId];
        if (!r) return;
        if (typeof p.name === 'string') r.name = p.name;
        if (typeof p.description === 'string') r.description = p.description;
        if (typeof p.remoteUrl === 'string') r.remoteUrl = p.remoteUrl;
        if (typeof p.defaultBranch === 'string') r.defaultBranch = p.defaultBranch;
        if (Array.isArray(p.tags)) r.tags = p.tags.map(String);
        r.updatedAt = event.timestamp;
        break;
      }

      case 'repo.moved': {
        const repoId = String(event.repoId ?? p.repoId ?? '');
        const targetGroupId = String(p.targetGroupId ?? event.groupId ?? '');
        const r = this.repos[repoId];
        const targetGroup = this.groups[targetGroupId];
        if (!r || !targetGroup || targetGroup.tenantId !== r.tenantId) return;
        r.groupId = targetGroupId;
        for (const ev of r.recentEvents) {
          ev.groupId = targetGroupId;
        }
        r.updatedAt = event.timestamp;
        break;
      }

      case 'repo.merged': {
        const sourceRepoId = String(p.sourceRepoId ?? '');
        const targetRepoId = String(p.targetRepoId ?? event.repoId ?? '');
        const source = this.repos[sourceRepoId];
        const target = this.repos[targetRepoId];
        if (source) {
          source.status = 'archived';
          if (targetRepoId) {
            source.mergedIntoRepoId = targetRepoId;
          }
          source.updatedAt = event.timestamp;
        }
        if (target) {
          if (Array.isArray(p.mergedTags)) {
            target.tags = p.mergedTags.map(String).slice(0, 24);
          }
          if (!target.workspaceId && typeof p.inheritedWorkspaceId === 'string' && p.inheritedWorkspaceId) {
            target.workspaceId = p.inheritedWorkspaceId;
          }
          if (!target.remoteUrl && typeof p.inheritedRemoteUrl === 'string' && p.inheritedRemoteUrl) {
            target.remoteUrl = p.inheritedRemoteUrl;
          }
          target.updatedAt = event.timestamp;
        }
        break;
      }

      case 'repo.ownership.transferred': {
        const repoId = String(event.repoId ?? p.repoId ?? '');
        const newOwnerId = String(p.newOwnerId ?? '');
        const previousOwnerRole = p.previousOwnerRole as RepoRole | 'none' | undefined;
        const r = this.repos[repoId];
        if (!r || !isSafeRecordKey(newOwnerId)) return;
        const oldOwnerId = r.ownerId;
        this.ensurePrincipalPlaceholder(newOwnerId, event.timestamp);
        r.ownerId = newOwnerId;
        r.members[newOwnerId] = 'owner';
        if (oldOwnerId !== newOwnerId) {
          if (previousOwnerRole === 'none') {
            delete r.members[oldOwnerId];
          } else if (previousOwnerRole === 'reader') {
            r.members[oldOwnerId] = 'reader';
          } else if (previousOwnerRole === 'owner') {
            r.members[oldOwnerId] = 'owner';
          }
        }
        r.updatedAt = event.timestamp;
        break;
      }

      case 'repo.archived': {
        const repoId = String(event.repoId ?? p.repoId ?? '');
        const r = this.repos[repoId];
        if (!r) return;
        r.status = 'archived';
        r.updatedAt = event.timestamp;
        break;
      }

      case 'repo.role.granted': {
        const repoId = String(event.repoId ?? p.repoId ?? '');
        const principalId = String(p.principalId ?? '');
        const role = p.role as RepoRole;
        const r = this.repos[repoId];
        if (!r || !isSafeRecordKey(principalId)) return;
        this.ensurePrincipalPlaceholder(principalId, event.timestamp);
        r.members[principalId] = role;
        r.updatedAt = event.timestamp;
        break;
      }

      case 'repo.role.revoked': {
        const repoId = String(event.repoId ?? p.repoId ?? '');
        const principalId = String(p.principalId ?? '');
        const r = this.repos[repoId];
        if (!r || !isSafeRecordKey(principalId)) return;
        delete r.members[principalId];
        r.updatedAt = event.timestamp;
        break;
      }

      case 'stream.event.ingested': {
        this.applyStreamEventIngested(event);
        break;
      }
    }
  }

  private applyStreamEventIngested(event: BridgeEvent): void {
    const repoId = String(event.repoId ?? event.payload.repoId ?? '');
    const repo = this.repos[repoId];
    if (!repo) return;

    const p = event.payload;
    const tracking = this.getOrCreateTracking(repoId);
    const sourceEventId = String(p.sourceEventId ?? '');
    if (sourceEventId && tracking.ingestedIds.has(sourceEventId)) {
      return;
    }
    if (sourceEventId) {
      tracking.ingestedIds.add(sourceEventId);
    }

    const view = this.buildStreamEventViewFromBridgeEvent(event, repo);
    if (!view) return;
    if (view.sourceSeq <= 0) {
      view.sourceSeq = repo.metrics.lastSourceSeq + 1;
    }

    const {
      sourceSeq,
      type: eventType,
      category,
      actor,
      harness,
      sessionId,
      payloadBytes,
      blobBytes,
      totalBytes,
      sourceHash,
      sourcePrevHash,
      chainStatus
    } = view;

    const m = repo.metrics;
    m.totalEvents += 1;
    m.totalPayloadBytes += payloadBytes;
    m.totalBlobBytes += blobBytes;
    m.totalBytes += totalBytes;

    if (sourceSeq >= m.lastSourceSeq) {
      m.lastSourceSeq = sourceSeq;
      m.lastSourceEventId = sourceEventId || event.id;
      m.lastSourceHash = sourceHash;
    }

    const hashValid = chainStatus !== 'hash_mismatch';
    if (!hashValid) {
      tracking.hasHashMismatch = true;
      m.chainIntegrity = 'hash_mismatch';
      m.chainDiscontinuities += 1;
    } else {
      if (chainStatus === 'gap_detected') {
        if (m.chainIntegrity !== 'hash_mismatch') {
          m.chainIntegrity = 'gap_detected';
        }
        m.chainDiscontinuities += 1;
      } else if (m.chainIntegrity === 'empty') {
        m.chainIntegrity = 'verified';
      }

      if (sourceSeq <= tracking.verifiedContiguousSeq || tracking.pendingChainBySeq.has(sourceSeq)) {
        tracking.hasSeqConflict = true;
      } else if (
        sourceSeq === tracking.verifiedContiguousSeq + 1 &&
        sourcePrevHash === tracking.verifiedTipHash
      ) {
        tracking.verifiedContiguousSeq = sourceSeq;
        tracking.verifiedTipHash = sourceHash;
        while (true) {
          const nextSeq = tracking.verifiedContiguousSeq + 1;
          const nextLink = tracking.pendingChainBySeq.get(nextSeq);
          if (!nextLink || !nextLink.hashValid || nextLink.prevHash !== tracking.verifiedTipHash) {
            break;
          }
          tracking.pendingChainBySeq.delete(nextSeq);
          tracking.verifiedContiguousSeq = nextSeq;
          tracking.verifiedTipHash = nextLink.hash;
        }
      } else if (tracking.pendingChainBySeq.size < MAX_PENDING_CHAIN_LINKS) {
        tracking.pendingChainBySeq.set(sourceSeq, {
          sourceEventId: sourceEventId || event.id,
          hash: sourceHash,
          prevHash: sourcePrevHash,
          hashValid: true
        });
      } else {
        tracking.pendingOverflow = true;
      }

      if (
        m.chainIntegrity === 'gap_detected' &&
        !tracking.hasHashMismatch &&
        !tracking.hasSeqConflict &&
        !tracking.pendingOverflow &&
        m.lastSourceSeq > 0 &&
        tracking.pendingChainBySeq.size === 0 &&
        tracking.verifiedContiguousSeq === m.lastSourceSeq
      ) {
        m.chainIntegrity = 'verified';
        m.chainDiscontinuities = 0;
      }
    }

    if (category in m.eventCountsByCategory) {
      m.eventCountsByCategory[category] = (m.eventCountsByCategory[category] ?? 0) + 1;
    }
    if (isSafeRecordKey(eventType)) {
      m.eventCountsByType[eventType] = (m.eventCountsByType[eventType] ?? 0) + 1;
    }
    if (isSafeRecordKey(harness)) {
      const existingHarness = m.harnesses[harness];
      m.harnesses[harness] = {
        count: (existingHarness?.count ?? 0) + 1,
        lastSeenAt: event.timestamp
      };
    }
    if (isSafeRecordKey(actor.kind)) {
      m.actorKinds[actor.kind] = (m.actorKinds[actor.kind] ?? 0) + 1;
    }

    tracking.sessionIds.add(sessionId);
    m.activeSessionsCount = tracking.sessionIds.size;
    m.lastSessionId = sessionId;

    // Extract Number One domain intelligence signals
    if (eventType === 'lesson.captured') m.lessonsCount += 1;
    if (eventType === 'decision.recorded') m.decisionsCount += 1;
    if (eventType === 'directive.issued') m.directivesCount += 1;
    if (eventType === 'exec.crashed') m.crashesCount += 1;
    if (eventType === 'crew.assembled') m.partySessionsCount += 1;

    const issueId = typeof p.issueId === 'string' ? p.issueId : sourceEventId;
    if (eventType === 'issue.opened' || eventType === 'issue.reopened') {
      tracking.openIssueIds.add(issueId);
      m.openIssuesCount = tracking.openIssueIds.size;
    } else if (eventType === 'issue.resolved') {
      tracking.openIssueIds.delete(issueId);
      m.openIssuesCount = tracking.openIssueIds.size;
    }

    if (eventType === 'officer.kpi.measured') {
      const officerRole = p.officerRole;
      const score = typeof p.kpiScore === 'number' ? p.kpiScore : null;
      if (
        score !== null &&
        Number.isFinite(score) &&
        (officerRole === 'engineering' || officerRole === 'security' || officerRole === 'bridge')
      ) {
        m.officerKpis[officerRole] = Math.max(0, Math.min(100, Math.round(score * 10) / 10));
      }
    }

    if (!m.firstActivityAt || event.timestamp < m.firstActivityAt) {
      m.firstActivityAt = event.timestamp;
    }
    if (!m.lastActivityAt || event.timestamp > m.lastActivityAt) {
      m.lastActivityAt = event.timestamp;
    }

    // High-resolution token, tool-call, code churn, latency & per-session telemetry aggregation
    const tel = view.telemetry;
    const evInTok = tel?.inputTokens ?? 0;
    const evOutTok = tel?.outputTokens ?? 0;
    const evCacheTok = tel?.cacheReadTokens ?? 0;
    const evTotTok = tel?.totalTokens ?? (evInTok + evOutTok);
    const evToolCallCount = tel?.toolCallCount ?? tel?.toolCalls?.length ?? 0;
    const evLinesAdded = tel?.linesAdded ?? tel?.insertions ?? 0;
    const evLinesRemoved = tel?.linesRemoved ?? tel?.deletions ?? 0;
    const evLatMs = extractEventLatencyMs(view);
    const evIsError = isErrorStreamEvent(view);

    m.totalInputTokens = (m.totalInputTokens ?? 0) + evInTok;
    m.totalOutputTokens = (m.totalOutputTokens ?? 0) + evOutTok;
    m.totalCacheReadTokens = (m.totalCacheReadTokens ?? 0) + evCacheTok;
    m.totalTokens = (m.totalTokens ?? 0) + evTotTok;
    m.toolCallsCount = (m.toolCallsCount ?? 0) + evToolCallCount;
    m.linesAdded = (m.linesAdded ?? 0) + evLinesAdded;
    m.linesRemoved = (m.linesRemoved ?? 0) + evLinesRemoved;

    if (tel?.toolCalls && tel.toolCalls.length > 0) {
      for (const tc of tel.toolCalls) {
        tracking.toolCounts.set(tc.name, (tracking.toolCounts.get(tc.name) ?? 0) + 1);
      }
    }
    if (evLatMs !== null) {
      tracking.latencySamplesMs.push(evLatMs);
      if (tracking.latencySamplesMs.length > MAX_LATENCY_SAMPLES_PER_REPO) {
        tracking.latencySamplesMs.shift();
      }
    }
    this.recordSessionEvent(tracking, view, evTotTok);

    const tsMs = Date.parse(event.timestamp);
    if (Number.isFinite(tsMs)) {
      const prevSample = tracking.samples[tracking.samples.length - 1];
      tracking.samples.push({ tsMs, bytes: totalBytes, tokens: evTotTok });
      if (prevSample && tsMs < prevSample.tsMs) {
        tracking.samples.sort((a, b) => a.tsMs - b.tsMs);
      }
      const bMs = Math.floor(tsMs / BUCKET_WINDOW_MS) * BUCKET_WINDOW_MS;
      const b = tracking.bucketMap.get(bMs) ?? {
        events: 0,
        bytes: 0,
        tokens: 0,
        latencySumMs: 0,
        latencyCount: 0,
        toolCalls: 0,
        errors: 0
      };
      b.events += 1;
      b.bytes += totalBytes;
      b.tokens += evTotTok;
      if (evLatMs !== null) {
        b.latencySumMs += evLatMs;
        b.latencyCount += 1;
      }
      b.toolCalls += evToolCallCount;
      if (evIsError) b.errors += 1;
      tracking.bucketMap.set(bMs, b);

      // Trim expired buckets (> 10 minutes old relative to latest activity) to bound memory
      const latestTsMs = tracking.samples[tracking.samples.length - 1]?.tsMs ?? tsMs;
      const latestBucketMs = Math.floor(latestTsMs / BUCKET_WINDOW_MS) * BUCKET_WINDOW_MS;
      const cutoffBucket = latestBucketMs - BUCKET_COUNT * BUCKET_WINDOW_MS * 2;
      if (tracking.bucketMap.size > BUCKET_COUNT * 3) {
        for (const key of tracking.bucketMap.keys()) {
          if (key < cutoffBucket) tracking.bucketMap.delete(key);
        }
      }
      // Trim sliding samples (> 5m old relative to latest sample)
      const sampleCutoff = latestTsMs - SLIDING_SAMPLE_MAX_AGE_MS;
      while (tracking.samples.length > 0 && tracking.samples[0]!.tsMs < sampleCutoff) {
        tracking.samples.shift();
      }
    }

    this.applyAgentAndTaskStreamProjection(repo, view);

    const prevRecentTail = repo.recentEvents[repo.recentEvents.length - 1];
    repo.recentEvents.push(view);
    if (prevRecentTail && view.ingestedAt < prevRecentTail.ingestedAt) {
      repo.recentEvents.sort(
        (a, b) => a.ingestedAt.localeCompare(b.ingestedAt) || a.bridgeSeq - b.bridgeSeq
      );
    }
    if (repo.recentEvents.length > MAX_RECENT_EVENTS_PER_REPO) {
      repo.recentEvents.splice(0, repo.recentEvents.length - MAX_RECENT_EVENTS_PER_REPO);
    }
    if (!repo.updatedAt || event.timestamp > repo.updatedAt) {
      repo.updatedAt = event.timestamp;
    }
  }

  /**
   * Reconstructs an `IngestedStreamEventView` from any persisted `stream.event.ingested` BridgeEvent,
   * always reflecting the repo's current tenant/group/owner placement and full subtask/subprocess & promptTrace metadata.
   */
  public buildStreamEventViewFromBridgeEvent(
    event: BridgeEvent,
    repoOverride?: RepoStreamRecord
  ): IngestedStreamEventView | null {
    if (event.type !== 'stream.event.ingested') return null;
    const repoId = String(event.repoId ?? event.payload.repoId ?? '');
    const repo = repoOverride ?? this.repos[repoId];
    if (!repo) return null;

    const p = event.payload;
    const sourceEventId = String(p.sourceEventId ?? '');
    const sourceSeq = Number(p.sourceSeq ?? 0);
    const sourceTimestamp = String(p.sourceTimestamp ?? event.timestamp);
    const eventType = String(p.sourceType ?? 'workspace.snapshot') as NumberOneEventType;
    const category = String(p.category ?? 'workspace') as StreamEventCategory;
    const actor = (p.sourceActor as NumberOneActor | undefined) ?? {
      kind: 'numberone',
      id: event.actorId
    };
    const harness = String(p.harness ?? 'cli');
    const sessionId = String(p.sessionId ?? 'default');
    const summary = String(p.summary ?? '');
    const tags = Array.isArray(p.tags) ? p.tags.map(String) : [];
    const affectedPaths = Array.isArray(p.affectedPaths) ? p.affectedPaths.map(String) : [];
    const payloadBytes = Number(p.payloadBytes ?? 0);
    const blobCount = Number(p.blobCount ?? 0);
    const blobBytes = Number(p.blobBytes ?? 0);
    const totalBytes = payloadBytes + blobBytes;
    const sourceHash = String(p.sourceHash ?? GENESIS_HASH);
    const sourcePrevHash = String(p.sourcePrevHash ?? GENESIS_HASH);
    const chainVerified = Boolean(p.chainVerified);
    const chainStatus =
      (p.chainStatus as ChainIntegrityStatus | undefined) ??
      (chainVerified ? 'verified' : 'gap_detected');

    let promptTrace: PromptTraceView | undefined;
    if (p.promptTrace && typeof p.promptTrace === 'object' && !Array.isArray(p.promptTrace)) {
      const rawPt = p.promptTrace as Record<string, unknown>;
      const pt: PromptTraceView = {};
      if (typeof rawPt.promptId === 'string' && rawPt.promptId) pt.promptId = rawPt.promptId;
      if (typeof rawPt.input === 'string' && rawPt.input) pt.input = rawPt.input;
      if (typeof rawPt.inference === 'string' && rawPt.inference) pt.inference = rawPt.inference;
      if (typeof rawPt.output === 'string' && rawPt.output) pt.output = rawPt.output;
      if (typeof rawPt.model === 'string' && rawPt.model) pt.model = rawPt.model;
      if (typeof rawPt.latencyMs === 'number' && Number.isFinite(rawPt.latencyMs)) pt.latencyMs = rawPt.latencyMs;
      if (pt.input || pt.inference || pt.output) {
        promptTrace = pt;
      }
    }

    const agent =
      p.agent && typeof p.agent === 'object' && !Array.isArray(p.agent)
        ? (p.agent as StreamAgentMeta)
        : undefined;
    const taskStream =
      p.taskStream && typeof p.taskStream === 'object' && !Array.isArray(p.taskStream)
        ? (p.taskStream as StreamTaskMeta)
        : undefined;
    const enrichment =
      p.enrichment && typeof p.enrichment === 'object' && !Array.isArray(p.enrichment)
        ? (p.enrichment as StreamEnrichmentMeta)
        : undefined;
    const command = typeof p.command === 'string' ? p.command : taskStream?.command ?? agent?.command;
    const pid =
      typeof p.pid === 'number' && Number.isFinite(p.pid) && p.pid > 0
        ? Math.round(p.pid)
        : taskStream?.pid ?? agent?.pid;
    const exitCode =
      typeof p.exitCode === 'number' || p.exitCode === null
        ? (p.exitCode as number | null)
        : taskStream?.exitCode ?? agent?.exitCode;
    const durationMs =
      typeof p.durationMs === 'number' && Number.isFinite(p.durationMs)
        ? Math.max(0, Math.round(p.durationMs))
        : taskStream?.durationMs;
    const officerRole = typeof p.officerRole === 'string' && p.officerRole ? p.officerRole : undefined;
    const kpiScore = typeof p.kpiScore === 'number' && Number.isFinite(p.kpiScore) ? p.kpiScore : undefined;
    const telemetry =
      p.telemetry && typeof p.telemetry === 'object' && !Array.isArray(p.telemetry)
        ? (p.telemetry as StreamEventTelemetryDetail)
        : undefined;

    return {
      bridgeSeq: event.globalSeq,
      bridgeEventId: event.id,
      ingestedAt: event.timestamp,
      repoId,
      tenantId: repo.tenantId,
      groupId: repo.groupId,
      ownerId: repo.ownerId,
      sourceEventId,
      sourceSeq,
      sourceTimestamp,
      type: eventType,
      category,
      actor,
      harness,
      sessionId,
      ...(event.correlationId ? { correlationId: event.correlationId } : {}),
      ...(event.causationId ? { causationId: event.causationId } : {}),
      summary,
      tags,
      affectedPaths,
      payloadBytes,
      blobCount,
      blobBytes,
      totalBytes,
      sourceHash,
      sourcePrevHash,
      chainVerified,
      chainStatus,
      ...(promptTrace ? { promptTrace } : {}),
      ...(agent ? { agent } : {}),
      ...(taskStream ? { taskStream } : {}),
      ...(enrichment ? { enrichment } : {}),
      ...(command ? { command } : {}),
      ...(pid !== undefined ? { pid } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(officerRole ? { officerRole } : {}),
      ...(kpiScore !== undefined ? { kpiScore } : {}),
      ...(telemetry ? { telemetry } : {})
    };
  }

  private applyAgentAndTaskStreamProjection(
    repo: RepoStreamRecord,
    view: IngestedStreamEventView
  ): void {
    if (!view.agent && !view.taskStream) return;
    if (!repo.agents) repo.agents = {};
    if (!repo.taskStreams) repo.taskStreams = {};

    const agentMeta = view.agent;
    const taskMeta = view.taskStream;

    if (agentMeta && isSafeRecordKey(agentMeta.id)) {
      const existing = Object.prototype.hasOwnProperty.call(repo.agents, agentMeta.id)
        ? repo.agents[agentMeta.id]
        : undefined;
      const nextStatus = agentMeta.status;
      const terminal = isTerminalAgentStatus(nextStatus);
      const nextParentAgentId = agentMeta.parentAgentId ?? existing?.parentAgentId;
      const nextRootAgentId =
        agentMeta.rootAgentId ?? existing?.rootAgentId ?? nextParentAgentId ?? agentMeta.id;
      const nextTaskStreamId = agentMeta.taskStreamId ?? taskMeta?.id ?? existing?.taskStreamId;
      const nextParentTaskStreamId =
        agentMeta.parentTaskStreamId ?? taskMeta?.parentTaskStreamId ?? existing?.parentTaskStreamId;
      const pid = agentMeta.pid ?? view.pid ?? existing?.pid;
      const command = agentMeta.command ?? view.command ?? existing?.command;
      const cwd = agentMeta.cwd ?? existing?.cwd;
      const exitCode =
        agentMeta.exitCode !== undefined
          ? agentMeta.exitCode
          : view.exitCode !== undefined
            ? view.exitCode
            : existing?.exitCode;
      const signal = agentMeta.signal !== undefined ? agentMeta.signal : existing?.signal;

      repo.agents[agentMeta.id] = {
        id: agentMeta.id,
        name: agentMeta.name || existing?.name || agentMeta.id,
        role: agentMeta.role || existing?.role || 'subprocess',
        kind: agentMeta.kind || existing?.kind || 'subprocess',
        harness: agentMeta.harness ?? existing?.harness ?? view.harness,
        status: nextStatus,
        ...(nextParentAgentId ? { parentAgentId: nextParentAgentId } : {}),
        rootAgentId: nextRootAgentId,
        sessionId: existing?.sessionId ?? view.sessionId,
        ...(nextTaskStreamId ? { taskStreamId: nextTaskStreamId } : {}),
        ...(nextParentTaskStreamId ? { parentTaskStreamId: nextParentTaskStreamId } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(command ? { command } : {}),
        ...(cwd ? { cwd } : {}),
        ...(view.enrichment?.digest || existing?.enrichmentDigest
          ? { enrichmentDigest: view.enrichment?.digest ?? existing?.enrichmentDigest }
          : {}),
        startedAt:
          existing?.startedAt && existing.startedAt < view.ingestedAt ? existing.startedAt : view.ingestedAt,
        updatedAt:
          existing?.updatedAt && existing.updatedAt > view.ingestedAt ? existing.updatedAt : view.ingestedAt,
        ...(terminal ? { endedAt: view.ingestedAt } : existing?.endedAt ? { endedAt: existing.endedAt } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(signal !== undefined ? { signal } : {}),
        eventCount: (existing?.eventCount ?? 0) + 1,
        lastSeq: Math.max(existing?.lastSeq ?? 0, view.sourceSeq),
        lastSummary: view.summary.slice(0, 240)
      };
      trimBoundedMap(repo.agents, MAX_AGENTS_PER_REPO, isTerminalAgentStatus);
    }

    if (taskMeta && isSafeRecordKey(taskMeta.id)) {
      const existing = Object.prototype.hasOwnProperty.call(repo.taskStreams, taskMeta.id)
        ? repo.taskStreams[taskMeta.id]
        : undefined;
      const nextStatus = taskMeta.status;
      const terminal = isTerminalTaskStatus(nextStatus);
      const parentTaskStreamId =
        taskMeta.parentTaskStreamId ?? agentMeta?.parentTaskStreamId ?? existing?.parentTaskStreamId;
      const parentAgentId =
        taskMeta.parentAgentId ?? agentMeta?.parentAgentId ?? existing?.parentAgentId;
      const rootTaskStreamId =
        taskMeta.rootTaskStreamId ??
        existing?.rootTaskStreamId ??
        (parentTaskStreamId && repo.taskStreams[parentTaskStreamId]?.rootTaskStreamId) ??
        parentTaskStreamId ??
        taskMeta.id;
      const parentDepth =
        parentTaskStreamId && Object.prototype.hasOwnProperty.call(repo.taskStreams, parentTaskStreamId)
          ? (repo.taskStreams[parentTaskStreamId]?.depth ?? 0) + 1
          : parentTaskStreamId
            ? 1
            : existing?.depth ?? 0;
      const depth = Math.min(8, parentDepth);
      const progressPct =
        taskMeta.progressPct !== undefined
          ? taskMeta.progressPct
          : nextStatus === 'completed'
            ? 100
            : existing?.progressPct;
      const pid = taskMeta.pid ?? view.pid ?? existing?.pid;
      const command = taskMeta.command ?? view.command ?? existing?.command;
      const cwd = taskMeta.cwd ?? existing?.cwd;
      const durationMs = taskMeta.durationMs ?? view.durationMs ?? existing?.durationMs;
      const exitCode =
        taskMeta.exitCode !== undefined
          ? taskMeta.exitCode
          : view.exitCode !== undefined
            ? view.exitCode
            : existing?.exitCode;
      const signal = taskMeta.signal !== undefined ? taskMeta.signal : existing?.signal;

      repo.taskStreams[taskMeta.id] = {
        id: taskMeta.id,
        title: taskMeta.title || existing?.title || view.summary.slice(0, 180),
        kind: taskMeta.kind || existing?.kind || 'subprocess',
        phase: taskMeta.phase || existing?.phase || 'progress',
        status: nextStatus,
        agentId: taskMeta.agentId ?? agentMeta?.id ?? existing?.agentId ?? view.actor.id,
        agentName:
          taskMeta.agentName ?? agentMeta?.name ?? existing?.agentName ?? view.actor.name ?? view.actor.id,
        ...(taskMeta.agentRole ?? agentMeta?.role ?? existing?.agentRole
          ? { agentRole: taskMeta.agentRole ?? agentMeta?.role ?? existing?.agentRole }
          : {}),
        ...(parentTaskStreamId ? { parentTaskStreamId } : {}),
        ...(parentAgentId ? { parentAgentId } : {}),
        rootTaskStreamId,
        depth,
        harness: taskMeta.harness ?? existing?.harness ?? view.harness,
        sessionId: existing?.sessionId ?? view.sessionId,
        ...(command ? { command } : {}),
        ...(cwd ? { cwd } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(view.enrichment || existing?.enrichment
          ? { enrichment: view.enrichment ?? existing?.enrichment }
          : {}),
        startedAt:
          existing?.startedAt && existing.startedAt < view.ingestedAt ? existing.startedAt : view.ingestedAt,
        updatedAt:
          existing?.updatedAt && existing.updatedAt > view.ingestedAt ? existing.updatedAt : view.ingestedAt,
        ...(terminal ? { endedAt: view.ingestedAt } : existing?.endedAt ? { endedAt: existing.endedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(signal !== undefined ? { signal } : {}),
        ...(progressPct !== undefined ? { progressPct } : {}),
        ...(taskMeta.errorSignature ?? existing?.errorSignature
          ? { errorSignature: taskMeta.errorSignature ?? existing?.errorSignature }
          : {}),
        lastSummary: view.summary.slice(0, 240),
        ...(taskMeta.excerpt ?? existing?.lastExcerpt
          ? { lastExcerpt: taskMeta.excerpt ?? existing?.lastExcerpt }
          : {}),
        eventCount: (existing?.eventCount ?? 0) + 1,
        firstSeq: existing?.firstSeq ?? view.sourceSeq,
        lastSeq: Math.max(existing?.lastSeq ?? 0, view.sourceSeq)
      };
      trimBoundedMap(repo.taskStreams, MAX_TASK_STREAMS_PER_REPO, isTerminalTaskStatus);
    }

    const agentsList = Object.values(repo.agents);
    const tasksList = Object.values(repo.taskStreams);
    repo.metrics.activeAgentsCount = agentsList.filter((a) => !isTerminalAgentStatus(a.status)).length;
    repo.metrics.activeTasksCount = tasksList.filter((t) => !isTerminalTaskStatus(t.status)).length;
    repo.metrics.totalTasksCount = tasksList.length;
    repo.metrics.subprocessesCount = tasksList.filter(
      (t) => t.kind === 'subprocess' || t.kind === 'command'
    ).length;
  }

  /**
   * Computes fresh sliding-window metrics (`eventsPerMinute`, `bytesPerMinute`, `growthSeries`,
   * `activityStatus`) at `nowMs` without mutating historical event state.
   */
  public computeLiveMetrics(repoId: string, nowMs = Date.now()): StreamMetrics {
    const repo = this.repos[repoId];
    if (!repo) return createEmptyStreamMetrics();

    const tracking = this.repoTracking.get(repoId);
    const m = repo.metrics;

    let eventsLast1m = 0;
    let eventsLast5m = 0;
    let bytesLast1m = 0;
    let tokensLast1m = 0;

    if (tracking) {
      const cutoff5m = nowMs - 5 * 60_000;
      const cutoff1m = nowMs - 60_000;
      while (tracking.samples.length > 0 && tracking.samples[0]!.tsMs < cutoff5m) {
        tracking.samples.shift();
      }
      for (const sample of tracking.samples) {
        if (sample.tsMs >= cutoff5m) {
          eventsLast5m++;
          if (sample.tsMs >= cutoff1m) {
            eventsLast1m++;
            bytesLast1m += sample.bytes;
            tokensLast1m += sample.tokens;
          }
        }
      }
    }

    const latSamples = tracking?.latencySamplesMs ?? [];
    let avgLatencyMs: number | null = null;
    let p50LatencyMs: number | null = null;
    let p95LatencyMs: number | null = null;
    let maxLatencyMs: number | null = null;
    if (latSamples.length > 0) {
      const sorted = [...latSamples].sort((a, b) => a - b);
      avgLatencyMs = Math.round(sorted.reduce((acc, v) => acc + v, 0) / sorted.length);
      p50LatencyMs = computeQuantileSorted(sorted, 0.5);
      p95LatencyMs = computeQuantileSorted(sorted, 0.95);
      maxLatencyMs = Math.round(sorted[sorted.length - 1]!);
    }

    const topTools: TopToolCount[] = tracking
      ? Array.from(tracking.toolCounts.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 12)
          .map(([name, count]) => ({ name, count }))
      : (m.topTools ?? []);

    const sessions: StreamSessionSummary[] = tracking
      ? Array.from(tracking.sessions.values())
          .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
          .slice(0, MAX_SESSIONS_PER_REPO_VIEW)
          .map((s) => ({
            ...s,
            status: computeActivityStatus(s.lastActivityAt, nowMs)
          }))
      : [];

    const healthScore = computeStreamHealthScore(m, p95LatencyMs);

    return {
      ...m,
      eventsLast1m,
      eventsLast5m,
      bytesLast1m,
      eventsPerMinute: eventsLast1m,
      bytesPerMinute: bytesLast1m,
      tokensPerMinute: tokensLast1m,
      totalInputTokens: m.totalInputTokens ?? 0,
      totalOutputTokens: m.totalOutputTokens ?? 0,
      totalCacheReadTokens: m.totalCacheReadTokens ?? 0,
      totalTokens: m.totalTokens ?? 0,
      toolCallsCount: m.toolCallsCount ?? 0,
      topTools,
      linesAdded: m.linesAdded ?? 0,
      linesRemoved: m.linesRemoved ?? 0,
      avgLatencyMs,
      p50LatencyMs,
      p95LatencyMs,
      maxLatencyMs,
      healthScore,
      sessions,
      growthSeries: tracking ? buildGrowthSeries(tracking.bucketMap, nowMs) : [],
      eventCountsByCategory: { ...m.eventCountsByCategory },
      eventCountsByType: { ...m.eventCountsByType },
      harnesses: { ...m.harnesses },
      actorKinds: { ...m.actorKinds },
      officerKpis: { ...m.officerKpis },
      activityStatus: computeActivityStatus(m.lastActivityAt, nowMs)
    };
  }

  public buildRepoStreamView(
    actor: AuthenticatedPrincipal,
    repoId: string,
    nowMs = Date.now(),
    viewOptions?: { compact?: boolean; maxRecentEvents?: number }
  ): RepoStreamSummaryView | null {
    const repo = this.repos[repoId];
    if (!repo) return null;
    const authority = evaluateRepoAuthority(this, actor, repoId);
    if (!authority.canRead) return null;

    const tenant = this.tenants[repo.tenantId];
    const group = this.groups[repo.groupId];
    const compact = Boolean(viewOptions?.compact);
    const maxRecent = Math.max(
      1,
      Math.min(MAX_SNAPSHOT_RECENT_EVENTS, viewOptions?.maxRecentEvents ?? MAX_SNAPSHOT_RECENT_EVENTS)
    );
    const recentSlice = compact
      ? []
      : maxRecent < MAX_SNAPSHOT_RECENT_EVENTS
        ? repo.recentEvents.slice(-maxRecent).map((ev) => {
            if (!ev.telemetry) return ev;
            const t = ev.telemetry;
            if (
              (!t.diffPreview || t.diffPreview.length <= 240) &&
              (!t.stdoutExcerpt || t.stdoutExcerpt.length <= 240) &&
              (!t.stderrExcerpt || t.stderrExcerpt.length <= 240)
            ) {
              return ev;
            }
            return {
              ...ev,
              telemetry: {
                ...t,
                ...(t.diffPreview && t.diffPreview.length > 240 ? { diffPreview: t.diffPreview.slice(0, 240) } : {}),
                ...(t.stdoutExcerpt && t.stdoutExcerpt.length > 240 ? { stdoutExcerpt: t.stdoutExcerpt.slice(0, 240) } : {}),
                ...(t.stderrExcerpt && t.stderrExcerpt.length > 240 ? { stderrExcerpt: t.stderrExcerpt.slice(0, 240) } : {})
              }
            };
          })
        : repo.recentEvents.slice(-MAX_SNAPSHOT_RECENT_EVENTS);

    const agents = compact
      ? []
      : Object.values(repo.agents ?? {})
          .sort((a, b) => {
            const activeDiff =
              Number(isTerminalAgentStatus(a.status)) - Number(isTerminalAgentStatus(b.status));
            if (activeDiff !== 0) return activeDiff;
            return b.updatedAt.localeCompare(a.updatedAt);
          })
          .slice(0, 60);

    const taskStreams = compact
      ? []
      : Object.values(repo.taskStreams ?? {})
          .sort((a, b) => {
            const activeDiff =
              Number(isTerminalTaskStatus(a.status)) - Number(isTerminalTaskStatus(b.status));
            if (activeDiff !== 0) return activeDiff;
            return b.updatedAt.localeCompare(a.updatedAt);
          })
          .slice(0, 80);

    return {
      repoId: repo.repoId,
      tenantId: repo.tenantId,
      tenantName: tenant?.name ?? repo.tenantId,
      tenantSlug: tenant?.slug ?? repo.tenantId,
      groupId: repo.groupId,
      groupName: group?.name ?? repo.groupId,
      groupSlug: group?.slug ?? repo.groupId,
      ownerId: repo.ownerId,
      ownerDisplayName: this.getPrincipalDisplayName(repo.ownerId),
      slug: repo.slug,
      name: repo.name,
      description: repo.description,
      remoteUrl: repo.remoteUrl,
      workspaceId: repo.workspaceId,
      defaultBranch: repo.defaultBranch,
      tags: [...repo.tags],
      status: repo.status,
      ...(repo.mergedIntoRepoId ? { mergedIntoRepoId: repo.mergedIntoRepoId } : {}),
      members: { ...repo.members },
      effectiveAuthority: authority,
      metrics: compact ? { ...this.computeLiveMetrics(repoId, nowMs), sessions: [] } : this.computeLiveMetrics(repoId, nowMs),
      recentEvents: recentSlice,
      agents,
      taskStreams
    };
  }

  private isGroupEffectivelyActive(group?: GroupRecord | null): boolean {
    if (!group || group.status !== 'active') return false;
    const tenant = this.tenants[group.tenantId];
    return Boolean(tenant && tenant.status === 'active');
  }

  private isRepoEffectivelyActive(repo?: RepoStreamRecord | null): boolean {
    if (!repo || repo.status !== 'active') return false;
    const tenant = this.tenants[repo.tenantId];
    if (!tenant || tenant.status !== 'active') return false;
    const group = this.groups[repo.groupId];
    if (!group || group.status !== 'active') return false;
    return true;
  }

  /**
   * Builds the RBAC-filtered multi-dimensional aggregated view grouped by Tenant, Group, or Owner.
   */
  public buildAggregatedView(
    actor: AuthenticatedPrincipal,
    options: {
      groupBy: AggregationGroupBy;
      tenantId?: string;
      groupId?: string;
      ownerId?: string;
      repoId?: string;
      search?: string;
      includeArchived?: boolean;
      compact?: boolean;
      maxRecentEventsPerRepo?: number;
      nowMs?: number;
    }
  ): AggregatedView {
    const nowMs = options.nowMs ?? Date.now();
    const needle = options.search?.trim().toLowerCase() || '';
    const explicitArchivedTarget = Boolean(
      options.groupId && isArchivedSystemGroup(this.groups[options.groupId])
    );
    const includeArchived = Boolean(options.includeArchived) || explicitArchivedTarget;

    const visibleStreams: RepoStreamSummaryView[] = [];
    for (const repo of Object.values(this.repos)) {
      if (!this.isRepoEffectivelyActive(repo)) continue;
      if (options.tenantId && repo.tenantId !== options.tenantId) continue;
      if (options.groupId && repo.groupId !== options.groupId) continue;
      if (options.ownerId && repo.ownerId !== options.ownerId) continue;
      if (options.repoId && repo.repoId !== options.repoId) continue;
      if (!includeArchived && isArchivedSystemGroup(this.groups[repo.groupId])) continue;

      const view = this.buildRepoStreamView(actor, repo.repoId, nowMs, {
        compact: options.compact,
        ...(options.maxRecentEventsPerRepo !== undefined
          ? { maxRecentEvents: options.maxRecentEventsPerRepo }
          : {})
      });
      if (!view) continue;

      if (needle) {
        const hay = `${view.name} ${view.slug} ${view.tenantName} ${view.groupName} ${view.ownerDisplayName} ${view.ownerId} ${view.tags.join(' ')}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }

      visibleStreams.push(view);
    }

    visibleStreams.sort((a, b) => {
      const timeA = a.metrics.lastActivityAt ?? '';
      const timeB = b.metrics.lastActivityAt ?? '';
      if (timeA !== timeB) return timeB.localeCompare(timeA);
      return a.name.localeCompare(b.name);
    });

    const buckets: AggregatedBucket[] = [];
    const seenTenants = new Set<string>();
    const seenGroups = new Set<string>();
    const seenOwners = new Set<string>();

    for (const s of visibleStreams) {
      seenTenants.add(s.tenantId);
      seenGroups.add(s.groupId);
      seenOwners.add(s.ownerId);
    }

    if (options.groupBy === 'tenant') {
      // Include authorized active tenants even if they currently have 0 repos (unless filtered out)
      const tenantIds = new Set<string>(seenTenants);
      if (!needle && !options.repoId && !options.ownerId && !options.groupId) {
        for (const tenant of Object.values(this.tenants)) {
          if (tenant.status !== 'active') continue;
          if (options.tenantId && tenant.tenantId !== options.tenantId) continue;
          if (canReadTenant(this, actor, tenant.tenantId)) {
            tenantIds.add(tenant.tenantId);
            seenTenants.add(tenant.tenantId);
          }
        }
      }

      for (const tenantId of tenantIds) {
        const tenant = this.tenants[tenantId];
        if (!tenant || tenant.status !== 'active') continue;
        const tenantStreams = visibleStreams.filter((s) => s.tenantId === tenantId);

        const groupIds = new Set<string>(tenantStreams.map((s) => s.groupId));
        if (!needle && !options.repoId && !options.ownerId) {
          for (const g of Object.values(this.groups)) {
            if (g.tenantId === tenantId && g.status === 'active' && canReadGroup(this, actor, g.groupId)) {
              if (!includeArchived && isArchivedSystemGroup(g)) continue;
              if (!options.groupId || options.groupId === g.groupId) {
                groupIds.add(g.groupId);
                seenGroups.add(g.groupId);
              }
            }
          }
        }

        const subgroups = Array.from(groupIds)
          .map((gid) => {
            const g = this.groups[gid];
            if (!this.isGroupEffectivelyActive(g)) return null;
            const gStreams = tenantStreams.filter((s) => s.groupId === gid);
            return {
              groupId: g!.groupId,
              name: g!.name,
              slug: g!.slug,
              members: { ...g!.members },
              rollup: computeRollup(gStreams, nowMs),
              streams: gStreams
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
          .sort((a, b) => b.rollup.totalEvents - a.rollup.totalEvents || a.name.localeCompare(b.name));

        buckets.push({
          key: tenantId,
          groupBy: 'tenant',
          label: tenant.name,
          subtitle: `${tenant.slug} · Owner: ${this.getPrincipalDisplayName(tenant.ownerId)}`,
          tenantId,
          ownerId: tenant.ownerId,
          roles: { ...tenant.members },
          rollup: computeRollup(tenantStreams, nowMs),
          subgroups,
          streams: tenantStreams
        });
      }
    } else if (options.groupBy === 'group') {
      const groupIds = new Set<string>(seenGroups);
      if (!needle && !options.repoId && !options.ownerId) {
        for (const g of Object.values(this.groups)) {
          if (!this.isGroupEffectivelyActive(g)) continue;
          if (!includeArchived && isArchivedSystemGroup(g)) continue;
          if (options.tenantId && g.tenantId !== options.tenantId) continue;
          if (options.groupId && g.groupId !== options.groupId) continue;
          if (canReadGroup(this, actor, g.groupId)) {
            groupIds.add(g.groupId);
            seenGroups.add(g.groupId);
            seenTenants.add(g.tenantId);
          }
        }
      }

      for (const groupId of groupIds) {
        const g = this.groups[groupId];
        if (!this.isGroupEffectivelyActive(g)) continue;
        const tenant = this.tenants[g!.tenantId];
        const groupStreams = visibleStreams.filter((s) => s.groupId === groupId);
        buckets.push({
          key: groupId,
          groupBy: 'group',
          label: g!.name,
          subtitle: `${tenant?.name ?? g!.tenantId} / ${g!.slug}`,
          tenantId: g!.tenantId,
          groupId: g!.groupId,
          roles: { ...g!.members },
          rollup: computeRollup(groupStreams, nowMs),
          streams: groupStreams
        });
      }
    } else {
      // groupBy === 'owner'
      for (const ownerId of seenOwners) {
        const ownerStreams = visibleStreams.filter((s) => s.ownerId === ownerId);
        const ownerDisplay = this.getPrincipalDisplayName(ownerId);
        const tenantNames = Array.from(new Set(ownerStreams.map((s) => s.tenantName)));
        buckets.push({
          key: ownerId,
          groupBy: 'owner',
          label: ownerDisplay,
          subtitle: `${ownerId} · Tenants: ${tenantNames.join(', ')}`,
          ownerId,
          rollup: computeRollup(ownerStreams, nowMs),
          streams: ownerStreams
        });
      }
    }

    buckets.sort(
      (a, b) =>
        b.rollup.eventsPerMinute - a.rollup.eventsPerMinute ||
        b.rollup.totalEvents - a.rollup.totalEvents ||
        a.label.localeCompare(b.label)
    );

    const overallRollup = computeRollup(visibleStreams, nowMs);
    return {
      generatedAt: new Date(nowMs).toISOString(),
      bridgeSeq: this.lastSeq,
      bridgeHash: this.lastHash,
      groupBy: options.groupBy,
      totals: {
        ...overallRollup,
        tenantCount: seenTenants.size,
        groupCount: seenGroups.size,
        ownerCount: seenOwners.size
      },
      buckets
    };
  }

  public listActivePrincipals(): PrincipalRecord[] {
    return Object.values(this.principals)
      .filter((p) => p.status !== 'deleted')
      .sort((a, b) => a.principalId.localeCompare(b.principalId));
  }

  public findArchivedGroupForTenant(tenantId: string): GroupRecord | undefined {
    const tenant = this.tenants[tenantId];
    if (!tenant || tenant.status !== 'active') return undefined;
    return Object.values(this.groups).find(
      (g) => g.tenantId === tenantId && g.status === 'active' && isArchivedSystemGroup(g)
    );
  }

  public listVisibleArchivedRepos(
    actor: AuthenticatedPrincipal,
    filters: { tenantId?: string; groupId?: string; ownerId?: string; repoId?: string } = {}
  ): RepoStreamSummaryView[] {
    const nowMs = Date.now();
    const out: RepoStreamSummaryView[] = [];
    for (const r of Object.values(this.repos)) {
      if (!this.isRepoEffectivelyActive(r)) continue;
      if (!isArchivedSystemGroup(this.groups[r.groupId])) continue;
      if (filters.tenantId && r.tenantId !== filters.tenantId) continue;
      if (filters.groupId && r.groupId !== filters.groupId) continue;
      if (filters.ownerId && r.ownerId !== filters.ownerId) continue;
      if (filters.repoId && r.repoId !== filters.repoId) continue;
      if (!canReadRepo(this, actor, r.repoId)) continue;
      const view = this.buildRepoStreamView(actor, r.repoId, nowMs);
      if (view) out.push(view);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  public listActiveSanitizedPrincipals(): SanitizedPrincipalRecord[] {
    return Object.values(this.principals)
      .filter((p) => p.status !== 'deleted')
      .map((p) => sanitizePrincipal(p))
      .sort((a, b) => a.principalId.localeCompare(b.principalId));
  }

  public findActivePrincipalByEmail(email: string): PrincipalRecord | undefined {
    const norm = email.trim().toLowerCase();
    if (!norm) return undefined;
    const direct = this.principals[`user:${norm}`];
    if (direct && direct.status !== 'deleted' && direct.email?.trim().toLowerCase() === norm) {
      return direct;
    }
    for (const p of Object.values(this.principals)) {
      if (p.status !== 'deleted' && p.email && p.email.trim().toLowerCase() === norm) {
        return p;
      }
    }
    return undefined;
  }

  public hasAnyLocalPassword(): boolean {
    for (const p of Object.values(this.principals)) {
      if (p.status !== 'deleted' && typeof p.passwordHash === 'string' && p.passwordHash.startsWith('scrypt$')) {
        return true;
      }
    }
    return false;
  }

  public findActiveDeviceKeyByHash(candidate: string): DeviceKeyRecord | undefined {
    const digest = sha256Hex(candidate);
    const hit = this.deviceKeysByHash.get(digest);
    if (!hit || !hit.active) return undefined;
    const owner = this.principals[hit.principalId];
    if (owner?.status === 'deleted') return undefined;
    return hit;
  }

  public listVisibleDeviceKeys(
    actor: AuthenticatedPrincipal
  ): Array<Omit<DeviceKeyRecord, 'keyHash'>> {
    return Object.values(this.deviceKeys)
      .filter((dk) => dk.active && (actor.isSystemAdmin || dk.principalId === actor.principalId))
      .map(({ keyHash: _redacted, ...rest }) => rest)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public listVisibleTokens(
    actor: AuthenticatedPrincipal
  ): Array<Omit<ApiTokenRecord, 'tokenHash'>> {
    return Object.values(this.tokens)
      .filter((tok) => tok.active && (actor.isSystemAdmin || tok.principalId === actor.principalId))
      .map(({ tokenHash: _redacted, ...rest }) => rest)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public listVisibleTenants(actor: AuthenticatedPrincipal, includeArchived = false): TenantRecord[] {
    return Object.values(this.tenants)
      .filter((t) => (includeArchived || t.status === 'active') && canReadTenant(this, actor, t.tenantId))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  public listVisibleGroups(
    actor: AuthenticatedPrincipal,
    tenantId?: string,
    includeArchived = false
  ): GroupRecord[] {
    return Object.values(this.groups)
      .filter((g) => {
        if (tenantId && g.tenantId !== tenantId) return false;
        if (!includeArchived && !this.isGroupEffectivelyActive(g)) return false;
        return canReadGroup(this, actor, g.groupId);
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  public listVisibleRepos(
    actor: AuthenticatedPrincipal,
    filters: {
      tenantId?: string;
      groupId?: string;
      ownerId?: string;
      includeArchived?: boolean;
      compact?: boolean;
    } = {}
  ): RepoStreamSummaryView[] {
    const nowMs = Date.now();
    const out: RepoStreamSummaryView[] = [];
    for (const r of Object.values(this.repos)) {
      if (!filters.includeArchived && !this.isRepoEffectivelyActive(r)) continue;
      if (filters.tenantId && r.tenantId !== filters.tenantId) continue;
      if (filters.groupId && r.groupId !== filters.groupId) continue;
      if (filters.ownerId && r.ownerId !== filters.ownerId) continue;
      if (!canReadRepo(this, actor, r.repoId)) continue;
      const view = this.buildRepoStreamView(actor, r.repoId, nowMs, {
        compact: filters.compact
      });
      if (view) out.push(view);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Computes O(#repos) RBAC-scoped earliest and latest activity timestamps across visible streams
   * so Splunk-style "All time (Beginning of time)" views know the exact authorized journal horizon
   * without scanning disk or leaking timestamps across tenants.
   */
  public getVisibleJournalBounds(
    actor: AuthenticatedPrincipal,
    filters: { tenantId?: string; groupId?: string; ownerId?: string; repoId?: string } = {}
  ): JournalBounds {
    let earliest: string | null = null;
    let latest: string | null = null;
    let totalStreamEvents = 0;

    for (const r of Object.values(this.repos)) {
      if (!this.isRepoEffectivelyActive(r)) continue;
      if (filters.tenantId && r.tenantId !== filters.tenantId) continue;
      if (filters.groupId && r.groupId !== filters.groupId) continue;
      if (filters.ownerId && r.ownerId !== filters.ownerId) continue;
      if (filters.repoId && r.repoId !== filters.repoId) continue;
      if (!canReadRepo(this, actor, r.repoId)) continue;

      totalStreamEvents += r.metrics.totalEvents;
      const first = r.metrics.firstActivityAt;
      const last = r.metrics.lastActivityAt;
      if (first && (!earliest || first < earliest)) earliest = first;
      if (last && (!latest || last > latest)) latest = last;
    }

    return {
      earliestEventAt: earliest,
      latestEventAt: latest,
      totalStreamEvents
    };
  }

  private recordSessionEvent(
    tracking: InternalRepoTracking,
    view: IngestedStreamEventView,
    evTokens: number
  ): void {
    const sid = view.sessionId || 'default';
    const existing = tracking.sessions.get(sid);
    const tel = view.telemetry;
    const isErr = isErrorStreamEvent(view);
    const toolCount = tel?.toolCallCount ?? tel?.toolCalls?.length ?? 0;
    const model = tel?.model ?? view.promptTrace?.model;
    if (existing) {
      existing.eventCount += 1;
      existing.totalBytes += view.totalBytes;
      existing.inputTokens += tel?.inputTokens ?? 0;
      existing.outputTokens += tel?.outputTokens ?? 0;
      existing.cacheReadTokens += tel?.cacheReadTokens ?? 0;
      existing.toolCallsCount += toolCount;
      if (isErr) existing.errorsCount += 1;
      if (model) existing.lastModel = model;
      existing.lastHarness = view.harness;
      existing.lastEventType = view.type;
      existing.lastSummary = view.summary.slice(0, 180);
      if (view.ingestedAt < existing.firstActivityAt) existing.firstActivityAt = view.ingestedAt;
      if (view.ingestedAt > existing.lastActivityAt) existing.lastActivityAt = view.ingestedAt;
      void evTokens;
      return;
    }

    tracking.sessions.set(sid, {
      sessionId: sid,
      eventCount: 1,
      totalBytes: view.totalBytes,
      inputTokens: tel?.inputTokens ?? 0,
      outputTokens: tel?.outputTokens ?? 0,
      cacheReadTokens: tel?.cacheReadTokens ?? 0,
      toolCallsCount: toolCount,
      errorsCount: isErr ? 1 : 0,
      ...(model ? { lastModel: model } : {}),
      lastHarness: view.harness,
      lastEventType: view.type,
      lastSummary: view.summary.slice(0, 180),
      firstActivityAt: view.ingestedAt,
      lastActivityAt: view.ingestedAt
    });

    if (tracking.sessions.size > MAX_SESSIONS_PER_REPO_TRACKED) {
      const oldest = Array.from(tracking.sessions.values()).sort((a, b) =>
        a.lastActivityAt.localeCompare(b.lastActivityAt)
      );
      const dropCount = tracking.sessions.size - MAX_SESSIONS_PER_REPO_TRACKED;
      for (let i = 0; i < dropCount; i++) {
        tracking.sessions.delete(oldest[i]!.sessionId);
      }
    }
  }

  private getOrCreateTracking(repoId: string): InternalRepoTracking {
    let tracking = this.repoTracking.get(repoId);
    if (!tracking) {
      tracking = {
        ingestedIds: new Set<string>(),
        sessionIds: new Set<string>(),
        openIssueIds: new Set<string>(),
        samples: [],
        bucketMap: new Map(),
        latencySamplesMs: [],
        toolCounts: new Map(),
        sessions: new Map(),
        verifiedContiguousSeq: 0,
        verifiedTipHash: GENESIS_HASH,
        pendingChainBySeq: new Map(),
        hasHashMismatch: false,
        hasSeqConflict: false,
        pendingOverflow: false
      };
      this.repoTracking.set(repoId, tracking);
    }
    return tracking;
  }

  private ensurePrincipalPlaceholder(principalId: string, timestamp: string): void {
    if (!isSafeRecordKey(principalId) || this.principals[principalId]) return;
    this.principals[principalId] = {
      principalId,
      displayName: principalId,
      kind: principalId.startsWith('svc:') ? 'service' : 'human',
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }
}
