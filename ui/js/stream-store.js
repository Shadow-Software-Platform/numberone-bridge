import { CATEGORY_ORDER } from './formatters.js';
import {
  DEFAULT_TIME_RANGE,
  needsHistoryHydration,
  resolveTimeRange
} from './time-range.js';

const BUCKET_WINDOW_MS = 4_000;
const BUCKET_COUNT = 60;
const MAX_EVENTS_PER_STREAM = 5_000;
const MAX_PAUSED_BUFFER = 500;
const MAX_WIRE_FRAMES = 200;
const MAX_AUDIT_EVENTS = 160;
const MAX_ARRIVAL_RIPPLES = 48;

function createEmptyCategoryCounts() {
  const out = {};
  for (const cat of CATEGORY_ORDER) out[cat] = 0;
  return out;
}

export function computeActivityStatus(lastActivityAt, nowMs = Date.now()) {
  if (!lastActivityAt) return 'dormant';
  const ts = Date.parse(lastActivityAt);
  if (!Number.isFinite(ts)) return 'dormant';
  const ageMs = Math.max(0, nowMs - ts);
  if (ageMs <= 30_000) return 'hot';
  if (ageMs <= 5 * 60_000) return 'active';
  if (ageMs <= 60 * 60_000) return 'idle';
  return 'dormant';
}

export function annotateEventMeta(ev) {
  if (!ev || typeof ev !== 'object') return ev;
  if (ev._tsMs === undefined) {
    ev._tsMs = Date.parse(ev.ingestedAt || ev.sourceTimestamp || '');
  }
  if (ev._latMs === undefined) {
    if (typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs)) {
      ev._latMs = Math.max(0, Math.round(ev.durationMs));
    } else if (typeof ev.promptTrace?.latencyMs === 'number' && Number.isFinite(ev.promptTrace.latencyMs)) {
      ev._latMs = Math.max(0, Math.round(ev.promptTrace.latencyMs));
    } else if (typeof ev.telemetry?.latencyMs === 'number' && Number.isFinite(ev.telemetry.latencyMs)) {
      ev._latMs = Math.max(0, Math.round(ev.telemetry.latencyMs));
    } else if (typeof ev.latencyMs === 'number' && Number.isFinite(ev.latencyMs)) {
      ev._latMs = Math.max(0, Math.round(ev.latencyMs));
    } else {
      const ing = Date.parse(ev.ingestedAt || '');
      const src = Date.parse(ev.sourceTimestamp || '');
      const delta = Number.isFinite(ing) && Number.isFinite(src) ? Math.round(ing - src) : -1;
      // Ignore offline backfill sync age (> 15s) so historical pushes do not skew live latency
      ev._latMs = delta >= 0 && delta <= 15_000 ? delta : 0;
    }
  }
  if (ev._sizeBytes === undefined) {
    ev._sizeBytes = ev.totalBytes || ev.payloadBytes || 0;
  }
  return ev;
}

export function computeEventLatencyMs(ev) {
  if (!ev) return 0;
  if (typeof ev._latMs === 'number') return ev._latMs;
  annotateEventMeta(ev);
  return ev._latMs || 0;
}

export function getEventTimestampMs(ev) {
  if (!ev) return Number.NaN;
  if (typeof ev._tsMs === 'number') return ev._tsMs;
  annotateEventMeta(ev);
  return ev._tsMs;
}

function isTerminalTaskStatus(status) {
  return status === 'completed' || status === 'failed' || status === 'crashed' || status === 'cancelled';
}

function alignGrowthSeries(series, nowMs) {
  const currentBucket = Math.floor(nowMs / BUCKET_WINDOW_MS) * BUCKET_WINDOW_MS;
  const startBucket = currentBucket - (BUCKET_COUNT - 1) * BUCKET_WINDOW_MS;
  const map = new Map();
  if (Array.isArray(series)) {
    for (const b of series) {
      map.set(b.bucketStartMs, { events: b.events || 0, bytes: b.bytes || 0 });
    }
  }
  const out = [];
  for (let i = 0; i < BUCKET_COUNT; i++) {
    const bMs = startBucket + i * BUCKET_WINDOW_MS;
    const hit = map.get(bMs);
    out.push({
      bucketStartMs: bMs,
      events: hit ? hit.events : 0,
      bytes: hit ? hit.bytes : 0
    });
  }
  return out;
}

function mergeGrowthSeries(streams, nowMs) {
  const currentBucket = Math.floor(nowMs / BUCKET_WINDOW_MS) * BUCKET_WINDOW_MS;
  const startBucket = currentBucket - (BUCKET_COUNT - 1) * BUCKET_WINDOW_MS;
  const merged = new Map();

  for (const s of streams) {
    const series = s.displayMetrics?.growthSeries || [];
    for (const b of series) {
      const existing = merged.get(b.bucketStartMs) || { events: 0, bytes: 0 };
      existing.events += b.events || 0;
      existing.bytes += b.bytes || 0;
      merged.set(b.bucketStartMs, existing);
    }
  }

  const out = [];
  for (let i = 0; i < BUCKET_COUNT; i++) {
    const bMs = startBucket + i * BUCKET_WINDOW_MS;
    const hit = merged.get(bMs);
    out.push({
      bucketStartMs: bMs,
      events: hit ? hit.events : 0,
      bytes: hit ? hit.bytes : 0
    });
  }
  return out;
}

function eventDedupeKey(ev) {
  return ev.sourceEventId
    ? `s:${ev.sourceEventId}`
    : ev.bridgeSeq
      ? `b:${ev.bridgeSeq}`
      : `q:${ev.sourceSeq}`;
}

function mergeEventHistory(existing, incoming) {
  const byKey = new Map();
  for (const ev of existing || []) {
    if (!ev) continue;
    annotateEventMeta(ev);
    byKey.set(eventDedupeKey(ev), ev);
  }
  for (const ev of incoming || []) {
    if (!ev) continue;
    annotateEventMeta(ev);
    byKey.set(eventDedupeKey(ev), ev);
  }
  const list = Array.from(byKey.values());
  list.sort((a, b) => {
    const ta = a._tsMs;
    const tb = b._tsMs;
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return (a.bridgeSeq || 0) - (b.bridgeSeq || 0) || (a.sourceSeq || 0) - (b.sourceSeq || 0);
  });
  if (list.length > MAX_EVENTS_PER_STREAM) {
    return list.slice(list.length - MAX_EVENTS_PER_STREAM);
  }
  return list;
}

function mergeProjectedRecords(existing, incoming) {
  const map = new Map();
  for (const rec of existing || []) {
    if (rec && rec.id) map.set(rec.id, rec);
  }
  for (const rec of incoming || []) {
    if (rec && rec.id) map.set(rec.id, rec);
  }
  return Array.from(map.values());
}

/**
 * Derives the hierarchical parent -> child -> grandchild Subtask & Subprocess tree
 * for a stream strictly synchronized to the active History time window.
 */
function deriveWindowTasks(stream, windowEvents, bounds) {
  const byId = new Map();

  // 1. Seed from server-projected taskStreams if active during the window (or currently running in live mode)
  for (const t of stream.displayTaskStreams || []) {
    if (!t || !t.id) continue;
    const updMs = Date.parse(t.updatedAt || t.startedAt || '');
    const startMs = Date.parse(t.startedAt || t.updatedAt || '');
    const isRunning = !isTerminalTaskStatus(t.status);
    const overlapsWindow =
      bounds.isAllTime ||
      (Number.isFinite(updMs) && updMs >= bounds.startMs && updMs <= bounds.endMs) ||
      (Number.isFinite(startMs) && startMs >= bounds.startMs && startMs <= bounds.endMs) ||
      (bounds.isLive && isRunning);
    if (overlapsWindow) {
      byId.set(t.id, { ...t, windowEventCount: 0 });
    }
  }

  // 2. Fold every event inside the window that carries taskStream / agent metadata
  for (const ev of windowEvents) {
    const tm = ev.taskStream;
    if (!tm || !tm.id) continue;
    const existing = byId.get(tm.id);
    const ts = ev.ingestedAt || ev.sourceTimestamp || '';
    const terminal = isTerminalTaskStatus(tm.status);
    byId.set(tm.id, {
      id: tm.id,
      title: tm.title || existing?.title || ev.summary || tm.id,
      kind: tm.kind || existing?.kind || 'subprocess',
      phase: tm.phase || existing?.phase || 'progress',
      status: tm.status || existing?.status || 'running',
      agentId: tm.agentId || ev.agent?.id || existing?.agentId || ev.actor?.id || 'agent',
      agentName: tm.agentName || ev.agent?.name || existing?.agentName || ev.actor?.name || 'agent',
      agentRole: tm.agentRole || ev.agent?.role || existing?.agentRole || '',
      parentTaskStreamId: tm.parentTaskStreamId || ev.agent?.parentTaskStreamId || existing?.parentTaskStreamId || null,
      parentAgentId: tm.parentAgentId || ev.agent?.parentAgentId || existing?.parentAgentId || null,
      rootTaskStreamId: tm.rootTaskStreamId || existing?.rootTaskStreamId || tm.id,
      harness: tm.harness || existing?.harness || ev.harness || 'cli',
      command: tm.command || ev.command || existing?.command || '',
      pid: tm.pid || ev.pid || existing?.pid || null,
      durationMs: tm.durationMs ?? ev.durationMs ?? existing?.durationMs ?? null,
      exitCode: tm.exitCode !== undefined ? tm.exitCode : ev.exitCode !== undefined ? ev.exitCode : existing?.exitCode,
      signal: tm.signal !== undefined ? tm.signal : existing?.signal,
      progressPct:
        tm.progressPct !== undefined
          ? tm.progressPct
          : tm.status === 'completed'
            ? 100
            : existing?.progressPct,
      enrichment: ev.enrichment || existing?.enrichment || null,
      startedAt: existing?.startedAt && existing.startedAt < ts ? existing.startedAt : ts || existing?.startedAt || '',
      updatedAt: existing?.updatedAt && existing.updatedAt > ts ? existing.updatedAt : ts || existing?.updatedAt || '',
      endedAt: terminal ? ts : existing?.endedAt || null,
      lastSummary: ev.summary || existing?.lastSummary || '',
      lastExcerpt: tm.excerpt || existing?.lastExcerpt || '',
      errorSignature: tm.errorSignature || existing?.errorSignature || '',
      eventCount: existing ? Math.max(existing.eventCount || 0, (existing.windowEventCount || 0) + 1) : 1,
      windowEventCount: (existing?.windowEventCount || 0) + 1,
      lastSeq: Math.max(existing?.lastSeq || 0, ev.sourceSeq || 0)
    });
  }

  const all = Array.from(byId.values());
  if (all.length === 0) {
    return {
      flat: [],
      roots: [],
      activeCount: 0,
      totalCount: 0,
      subprocessCount: 0
    };
  }

  // Build parent -> child adjacency (safely breaking any malformed cycles)
  const childrenMap = new Map();
  const roots = [];
  for (const t of all) {
    const pid = t.parentTaskStreamId;
    if (pid && pid !== t.id && byId.has(pid)) {
      let arr = childrenMap.get(pid);
      if (!arr) {
        arr = [];
        childrenMap.set(pid, arr);
      }
      arr.push(t);
    } else {
      roots.push(t);
    }
  }

  const sortTasks = (arr) =>
    arr.sort((a, b) => {
      const actDiff = Number(isTerminalTaskStatus(a.status)) - Number(isTerminalTaskStatus(b.status));
      if (actDiff !== 0) return actDiff;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });

  sortTasks(roots);
  for (const arr of childrenMap.values()) sortTasks(arr);

  const flat = [];
  const visited = new Set();
  const walk = (node, depth, isLast) => {
    if (visited.has(node.id) || depth > 8) return;
    visited.add(node.id);
    const kids = childrenMap.get(node.id) || [];
    const entry = {
      ...node,
      depth,
      isLastChild: isLast,
      childCount: kids.length
    };
    flat.push(entry);
    kids.forEach((child, idx) => walk(child, depth + 1, idx === kids.length - 1));
  };
  roots.forEach((root, idx) => walk(root, 0, idx === roots.length - 1));

  // Catch any cycle orphans
  for (const t of all) {
    if (!visited.has(t.id)) walk(t, 0, true);
  }

  let activeCount = 0;
  let subprocessCount = 0;
  for (const t of flat) {
    if (!isTerminalTaskStatus(t.status)) activeCount++;
    if (t.kind === 'subprocess' || t.kind === 'command') subprocessCount++;
  }

  return {
    flat,
    roots,
    activeCount,
    totalCount: flat.length,
    subprocessCount
  };
}

/**
 * Computes window-scoped telemetry for a single stream synchronized to the Splunk time range.
 */
function computeStreamWindowMetrics(stream, windowEvents, windowTasks, bounds, historyTruncated) {
  const base = stream.displayMetrics || {};
  const categoryCounts = createEmptyCategoryCounts();
  const harnesses = {};
  const openIssues = new Set();
  let totalBytes = 0;
  let latencySum = 0;
  let latencyCount = 0;
  const latSamples = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let toolCallsCount = 0;
  const toolCounts = new Map();
  let linesAdded = 0;
  let linesRemoved = 0;
  let lessonsCount = 0;
  let decisionsCount = 0;
  let directivesCount = 0;
  let crashesCount = 0;
  let partySessionsCount = 0;
  let lastActivityAt = null;
  let lastSourceSeq = base.lastSourceSeq || 0;
  let chainIntegrity = windowEvents.length > 0 ? 'verified' : base.chainIntegrity || 'empty';

  for (const ev of windowEvents) {
    const sz = ev.totalBytes || ev.payloadBytes || 0;
    totalBytes += sz;
    const lat = computeEventLatencyMs(ev);
    if (lat > 0) {
      latencySum += lat;
      latencyCount++;
      latSamples.push(lat);
    }
    const tel = ev.telemetry;
    if (tel) {
      totalInputTokens += tel.inputTokens || 0;
      totalOutputTokens += tel.outputTokens || 0;
      totalCacheReadTokens += tel.cacheReadTokens || 0;
      const tcCount = tel.toolCallCount || tel.toolCalls?.length || 0;
      toolCallsCount += tcCount;
      for (const tc of tel.toolCalls || []) {
        if (tc?.name) toolCounts.set(tc.name, (toolCounts.get(tc.name) || 0) + 1);
      }
      linesAdded += tel.linesAdded || tel.insertions || 0;
      linesRemoved += tel.linesRemoved || tel.deletions || 0;
    }
    if (ev.category && ev.category in categoryCounts) {
      categoryCounts[ev.category] += 1;
    }
    const h = ev.harness || 'cli';
    if (!harnesses[h]) harnesses[h] = { count: 0, lastSeenAt: ev.ingestedAt || '' };
    harnesses[h].count += 1;
    harnesses[h].lastSeenAt = ev.ingestedAt || harnesses[h].lastSeenAt;

    if (ev.type === 'lesson.captured') lessonsCount += 1;
    if (ev.type === 'decision.recorded') decisionsCount += 1;
    if (ev.type === 'directive.issued') directivesCount += 1;
    if (ev.type === 'exec.crashed') crashesCount += 1;
    if (ev.type === 'crew.assembled') partySessionsCount += 1;
    if (ev.type === 'issue.opened' || ev.type === 'issue.reopened') {
      openIssues.add(ev.sourceEventId || String(ev.bridgeSeq));
    } else if (ev.type === 'issue.resolved') {
      openIssues.delete(ev.sourceEventId || String(ev.bridgeSeq));
    }

    if (ev.chainStatus === 'hash_mismatch') chainIntegrity = 'hash_mismatch';
    else if (ev.chainStatus === 'gap_detected' && chainIntegrity !== 'hash_mismatch') {
      chainIntegrity = 'gap_detected';
    }

    const ts = ev.ingestedAt || ev.sourceTimestamp || null;
    if (ts && (!lastActivityAt || ts > lastActivityAt)) lastActivityAt = ts;
    if ((ev.sourceSeq || 0) > lastSourceSeq) lastSourceSeq = ev.sourceSeq;
  }

  // If viewing All Time and server history was capped, preserve exact cumulative server counts
  if (bounds.isAllTime && historyTruncated && (base.totalEvents || 0) > windowEvents.length) {
    return {
      ...base,
      avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
      activeTasksCount: Math.max(base.activeTasksCount || 0, windowTasks.activeCount),
      totalTasksCount: Math.max(base.totalTasksCount || 0, windowTasks.totalCount),
      subprocessesCount: Math.max(base.subprocessesCount || 0, windowTasks.subprocessCount)
    };
  }

  const spanMinutes = Math.max(1 / 60, bounds.spanMs / 60_000);
  const eventsPerMinute = Math.round((windowEvents.length / spanMinutes) * 100) / 100;
  const bytesPerMinute = Math.round(totalBytes / spanMinutes);
  latSamples.sort((a, b) => a - b);
  const p50LatencyMs = latSamples.length > 0 ? latSamples[Math.floor((latSamples.length - 1) * 0.5)] : base.p50LatencyMs ?? null;
  const p95LatencyMs = latSamples.length > 0 ? latSamples[Math.floor((latSamples.length - 1) * 0.95)] : base.p95LatencyMs ?? null;
  const maxLatencyMs = latSamples.length > 0 ? latSamples[latSamples.length - 1] : base.maxLatencyMs ?? null;
  const topTools = toolCounts.size > 0
    ? Array.from(toolCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => ({ name, count }))
    : (base.topTools || []);
  const resolvedInTok = totalInputTokens > 0 ? totalInputTokens : (base.totalInputTokens || 0);
  const resolvedOutTok = totalOutputTokens > 0 ? totalOutputTokens : (base.totalOutputTokens || 0);
  const resolvedCacheTok = totalCacheReadTokens > 0 ? totalCacheReadTokens : (base.totalCacheReadTokens || 0);

  return {
    ...base,
    totalEvents: windowEvents.length,
    totalBytes,
    eventsPerMinute,
    bytesPerMinute,
    avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : (base.avgLatencyMs || 0),
    p50LatencyMs,
    p95LatencyMs,
    maxLatencyMs,
    totalInputTokens: resolvedInTok,
    totalOutputTokens: resolvedOutTok,
    totalCacheReadTokens: resolvedCacheTok,
    totalTokens: resolvedInTok + resolvedOutTok,
    toolCallsCount: toolCallsCount > 0 ? toolCallsCount : (base.toolCallsCount || 0),
    topTools,
    linesAdded: linesAdded > 0 ? linesAdded : (base.linesAdded || 0),
    linesRemoved: linesRemoved > 0 ? linesRemoved : (base.linesRemoved || 0),
    eventCountsByCategory: categoryCounts,
    harnesses,
    lessonsCount,
    decisionsCount,
    directivesCount,
    openIssuesCount: openIssues.size,
    crashesCount,
    partySessionsCount,
    activeTasksCount: windowTasks.activeCount,
    totalTasksCount: windowTasks.totalCount,
    subprocessesCount: windowTasks.subprocessCount,
    lastSourceSeq,
    lastActivityAt: lastActivityAt || base.lastActivityAt || null,
    windowLastActivityAt: lastActivityAt,
    chainIntegrity
  };
}

function computeRollup(viewStreams, nowMs) {
  const categoryTotals = createEmptyCategoryCounts();
  const harnessTotals = new Map();
  let hotStreamCount = 0;
  let activeStreamCount = 0;
  let totalEvents = 0;
  let totalBytes = 0;
  let eventsPerMinute = 0;
  let bytesPerMinute = 0;
  let verifiedChainCount = 0;
  let lessonsCount = 0;
  let decisionsCount = 0;
  let directivesCount = 0;
  let openIssuesCount = 0;
  let crashesCount = 0;
  let partySessionsCount = 0;
  let activeTasksCount = 0;
  let totalTasksCount = 0;
  let subprocessesCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let toolCallsCount = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  let activeAgentsCount = 0;
  const p95Samples = [];
  const toolTotals = new Map();
  let lastActivityAt = null;
  let latencySum = 0;
  let latencyCount = 0;

  for (const s of viewStreams) {
    const m = s.windowMetrics || s.displayMetrics;
    const status = computeActivityStatus(s.displayMetrics?.lastActivityAt || m.lastActivityAt, nowMs);
    if (status === 'hot') hotStreamCount++;
    if (status === 'hot' || status === 'active') activeStreamCount++;
    totalEvents += m.totalEvents || 0;
    totalBytes += m.totalBytes || 0;
    eventsPerMinute += m.eventsPerMinute || 0;
    bytesPerMinute += m.bytesPerMinute || 0;
    if (m.chainIntegrity === 'verified' || m.chainIntegrity === 'empty') {
      verifiedChainCount++;
    }
    lessonsCount += m.lessonsCount || 0;
    decisionsCount += m.decisionsCount || 0;
    directivesCount += m.directivesCount || 0;
    openIssuesCount += m.openIssuesCount || 0;
    crashesCount += m.crashesCount || 0;
    partySessionsCount += m.partySessionsCount || 0;
    activeTasksCount += m.activeTasksCount || 0;
    totalTasksCount += m.totalTasksCount || 0;
    subprocessesCount += m.subprocessesCount || 0;
    activeAgentsCount += m.activeAgentsCount || 0;
    totalInputTokens += m.totalInputTokens || 0;
    totalOutputTokens += m.totalOutputTokens || 0;
    totalCacheReadTokens += m.totalCacheReadTokens || 0;
    toolCallsCount += m.toolCallsCount || 0;
    linesAdded += m.linesAdded || 0;
    linesRemoved += m.linesRemoved || 0;
    if (typeof m.p95LatencyMs === 'number' && Number.isFinite(m.p95LatencyMs)) {
      p95Samples.push(m.p95LatencyMs);
    }
    for (const tc of m.topTools || []) {
      toolTotals.set(tc.name, (toolTotals.get(tc.name) || 0) + (tc.count || 0));
    }

    const evList = s.windowEvents || s.displayEvents || [];
    for (const ev of evList.slice(-32)) {
      const lat = computeEventLatencyMs(ev);
      if (lat > 0) {
        latencySum += lat;
        latencyCount++;
      }
    }

    for (const cat of CATEGORY_ORDER) {
      categoryTotals[cat] += m.eventCountsByCategory?.[cat] || 0;
    }
    for (const [h, info] of Object.entries(m.harnesses || {})) {
      harnessTotals.set(h, (harnessTotals.get(h) || 0) + (info.count || 0));
    }
    if (m.lastActivityAt && (!lastActivityAt || m.lastActivityAt > lastActivityAt)) {
      lastActivityAt = m.lastActivityAt;
    }
  }

  const topHarnesses = Array.from(harnessTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([harness, count]) => ({ harness, count }));

  const topTools = Array.from(toolTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => ({ name, count }));
  p95Samples.sort((a, b) => a - b);
  const p95LatencyMs = p95Samples.length > 0 ? p95Samples[Math.floor((p95Samples.length - 1) * 0.95)] : null;

  return {
    streamCount: viewStreams.length,
    hotStreamCount,
    activeStreamCount,
    totalEvents,
    totalBytes,
    eventsPerMinute: Math.round(eventsPerMinute * 100) / 100,
    bytesPerMinute: Math.round(bytesPerMinute),
    avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
    p95LatencyMs,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalTokens: totalInputTokens + totalOutputTokens,
    toolCallsCount,
    topTools,
    linesAdded,
    linesRemoved,
    activeAgentsCount,
    verifiedChainCount,
    lessonsCount,
    decisionsCount,
    directivesCount,
    openIssuesCount,
    crashesCount,
    partySessionsCount,
    activeTasksCount,
    totalTasksCount,
    subprocessesCount,
    topHarnesses,
    categoryTotals,
    growthSeries: mergeGrowthSeries(viewStreams, nowMs),
    lastActivityAt
  };
}

/**
 * Pure client-side reactive CQRS read model & per-stream demultiplexer.
 *
 * Hydrated and updated 100% by SSE frames (`snapshot`, `history.batch`, `history.complete`,
 * `stream.growth`, `topology.changed`), with Splunk-style time range filtering (defaulting to
 * Last 1 minute up to Beginning of time), glyph-based Category maintenance state, and full
 * multi-hop Subtask & Subprocess lineage trees.
 */
export class BridgeStreamStore {
  constructor(onFlush) {
    this.onFlush = onFlush;

    // Karen HUD & collapsible Tenant dashboard state
    this.highlightEffectsEnabled = false; // Default OFF per user specification
    this.dashboardCollapsed = false;
    this.focusedRepoId = null;
    this.hoveredRepoId = null;
    this.hoveredPoint = null; // { repoId, event }
    this.lockedPoint = null; // { repoId, event }
    this.activeBlade = null; // null | 'wire' | 'governance' | 'audit'
    this.arrivalRipples = [];

    // Splunk-like History time interval state (default: Last 1 minute rolling real-time)
    this.timeRange = { ...DEFAULT_TIME_RANGE };
    this.journalBounds = {
      earliestEventAt: null,
      latestEventAt: null,
      totalStreamEvents: 0
    };
    this.historyStatus = {
      loading: false,
      phase: 'idle', // 'idle' | 'fetching' | 'hydrating' | 'revealing'
      hydratedSinceMs: null,
      hydratedUntilMs: null,
      deliveredCount: 0,
      ingestedCount: 0,
      totalMatched: 0,
      progress: 0,
      truncated: false
    };

    // Non-blocking time-sliced history ingestion queue & progressive reveal choreography
    this.historyTimeSliceBudgetMs = 3.5;
    this._historyQueue = [];
    this._historyQueueOffset = 0;
    this._historyStaging = new Map(); // repoId -> Map<dedupeKey, ev>
    this._historyCompletePayload = null;
    this._historyDrainRaf = null;
    this.revealState = {
      active: false,
      startedAtMs: 0,
      durationMs: 750,
      generation: 0
    };
    this._viewRevision = 1;
    this._viewCache = null; // { revision, windowKey, view }

    // Category maintenance inline glyph editor state & feedback toast
    this.categoryAction = null; // null | { mode: 'create', tenantId } | { mode: 'edit', groupId } | { mode: 'archive', groupId } | { mode: 'move-stream', repoId }
    this.categoryNotice = null; // null | { message, isError, id }
    this._noticeTimer = null;

    // Subtasks & Subprocesses expansion state (repoIds explicitly toggled in dashboard)
    this.expandedTaskRepos = new Set();
    this.collapsedTaskRepos = new Set();

    // View & filter preferences (100% client-side, 0ms latency, zero SSE reconnects)
    this.groupBy = 'tenant'; // 'tenant' | 'group' | 'owner'
    this.sortBy = 'stable'; // 'stable' | 'velocity' | 'recent' | 'events'
    this.tenantFilter = '';
    this.groupFilter = '';
    this.statusFilter = 'all'; // 'all' | 'hot' | 'active' | 'idle'
    this.search = '';
    this.showArchived = false; // Persistent 'Archived' category streams hidden by default

    // Settings -> Maintenance screen state (100% SSE-hydrated)
    this.settingsTab = 'users'; // 'users' | 'tenants' | 'categories' | 'devices'
    this.settingsEdit = null; // null | { entity: 'user' | 'tenant' | 'category', id: string }

    // Session & runtime state hydrated from SSE
    this.hydrated = false;
    this.bridgeSeq = 0;
    this.bridgeHash = '';
    this.actor = null;
    this.authErrorCode = null;
    this.server = {
      devHeaderAuth: false,
      localAuthEnabled:
        typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.localAuthEnabled !== undefined
          ? Boolean(window.__BRIDGE_MAIN_VIEWER_CONFIG__.localAuthEnabled)
          : true,
      localNeedsSetup: Boolean(
        typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.localNeedsSetup
      ),
      localAdminEmail:
        (typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.localAdminEmail) || null,
      googleOAuthEnabled: Boolean(
        typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.googleOAuthEnabled
      ),
      googleOAuthMode:
        (typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.googleOAuthMode) || null,
      googleClientId:
        (typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.googleClientId) || null,
      simulatorAvailable: false,
      simulatorRunning: false,
      heartbeatMs: 15000
    };

    // Normalized entities
    this.tenantsById = new Map();
    this.groupsById = new Map();
    this.principalsById = new Map();
    this.deviceKeysById = new Map();
    this.streamsById = new Map(); // repoId -> ClientStreamState
    this.collapsedBuckets = new Set();

    // Live multiplexed wire & live audit journal (both 100% SSE-driven)
    this.wirePaused = false;
    this.wireFilter = 'all';
    this.wireFrames = [];
    this.wirePausedQueue = [];
    this.auditEvents = [];
    this.lastIntegrityReport = null;

    // Active inspector state
    this.selectedRepoId = null;
    this.inspectorCategoryFilter = 'all';
    this.inspectorTaskFilter = '';

    // Render scheduling & client performance metrics
    this.lastFrameRenderMs = 0;
    this._rafId = null;
    this._clockTimer = null;
    this._dirty = this._createEmptyDirty();
  }

  _createEmptyDirty() {
    return {
      telemetry: false,
      hudChrome: false,
      timeRange: false,
      categoryNotice: false,
      poi: false,
      structure: false,
      rollups: false,
      dirtyRepoIds: new Set(),
      wire: false,
      wireFullReset: false,
      audit: false,
      auditFullReset: false,
      integrity: false,
      inspector: false,
      inspectorRebuild: false,
      selectors: false,
      settings: false,
      runtime: false,
      transport: false,
      clock: false
    };
  }

  startClock() {
    if (this._clockTimer) return;
    this._clockTimer = setInterval(() => {
      if (!this.hydrated) return;
      this._dirty.clock = true;
      this._dirty.transport = true;
      this._dirty.telemetry = true;
      this._dirty.rollups = true;
      this.scheduleFlush();
    }, 1000);
  }

  stopClock() {
    if (this._clockTimer) {
      clearInterval(this._clockTimer);
      this._clockTimer = null;
    }
    if (this._noticeTimer) {
      clearTimeout(this._noticeTimer);
      this._noticeTimer = null;
    }
    if (this._rafId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this._rafId);
      } else {
        clearTimeout(this._rafId);
      }
      this._rafId = null;
    }
    this._cancelHistoryDrain();
  }

  _bumpViewRevision() {
    this._viewRevision += 1;
    this._viewCache = null;
  }

  _cancelHistoryDrain() {
    if (this._historyDrainRaf !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this._historyDrainRaf);
      } else {
        clearTimeout(this._historyDrainRaf);
      }
      this._historyDrainRaf = null;
    }
  }

  triggerReveal(durationMs = 750) {
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.revealState = {
      active: !reducedMotion,
      startedAtMs: nowPerf,
      durationMs: Math.max(150, durationMs),
      generation: (this.revealState?.generation || 0) + 1
    };
    if (reducedMotion && this.historyStatus.phase === 'revealing') {
      this.historyStatus.phase = 'idle';
    }
  }

  getRevealProgress(nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now()) {
    if (!this.revealState || !this.revealState.active) return 1;
    const elapsed = Math.max(0, nowPerf - this.revealState.startedAtMs);
    const raw = Math.min(1, elapsed / Math.max(1, this.revealState.durationMs));
    if (raw >= 1) {
      this.revealState.active = false;
      if (this.historyStatus.phase === 'revealing') {
        this.historyStatus.phase = 'idle';
        this._dirty.timeRange = true;
        this.scheduleFlush();
      }
      return 1;
    }
    // easeOutCubic for silky smooth emergence without jitter
    return 1 - Math.pow(1 - raw, 3);
  }

  scheduleFlush() {
    if (this._rafId !== null) return;
    const run = () => {
      this._rafId = null;
      const dirty = this._dirty;
      this._dirty = this._createEmptyDirty();
      const t0 = performance.now();
      try {
        this.onFlush(dirty, this);
      } finally {
        this.lastFrameRenderMs = Math.round((performance.now() - t0) * 100) / 100;
      }
    };
    this._rafId =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : setTimeout(run, 0);
  }

  markTransportDirty() {
    this._dirty.transport = true;
    this._dirty.runtime = true;
    this.scheduleFlush();
  }

  setAuthError(code) {
    this.authErrorCode = code || null;
    this._dirty.transport = true;
    this._dirty.runtime = true;
    this.scheduleFlush();
  }

  setGoogleOAuthEnabled(enabled) {
    this.setGoogleOAuthConfig({ enabled });
  }

  setGoogleOAuthConfig({ enabled, mode, clientId } = {}) {
    let changed = false;
    const next = { ...this.server };
    if (enabled !== undefined && next.googleOAuthEnabled !== Boolean(enabled)) {
      next.googleOAuthEnabled = Boolean(enabled);
      changed = true;
    }
    if (mode !== undefined && next.googleOAuthMode !== (mode || null)) {
      next.googleOAuthMode = mode || null;
      changed = true;
    }
    if (clientId !== undefined && next.googleClientId !== (clientId || null)) {
      next.googleClientId = clientId || null;
      changed = true;
    }
    if (changed) {
      this.server = next;
      this._dirty.runtime = true;
      this._dirty.transport = true;
      this.scheduleFlush();
    }
  }

  setLocalAuthConfig({ enabled, needsSetup, adminEmail } = {}) {
    let changed = false;
    const next = { ...this.server };
    if (enabled !== undefined && next.localAuthEnabled !== Boolean(enabled)) {
      next.localAuthEnabled = Boolean(enabled);
      changed = true;
    }
    if (needsSetup !== undefined && next.localNeedsSetup !== Boolean(needsSetup)) {
      next.localNeedsSetup = Boolean(needsSetup);
      changed = true;
    }
    if (adminEmail !== undefined && next.localAdminEmail !== (adminEmail || null)) {
      next.localAdminEmail = adminEmail || null;
      changed = true;
    }
    if (changed) {
      this.server = next;
      this._dirty.runtime = true;
      this._dirty.transport = true;
      this.scheduleFlush();
    }
  }

  resetForPrincipalSwitch() {
    this.hydrated = false;
    this.bridgeSeq = 0;
    this.bridgeHash = '';
    this.actor = null;
    this.tenantsById.clear();
    this.groupsById.clear();
    this.principalsById.clear();
    this.deviceKeysById.clear();
    this.streamsById.clear();
    this.wireFrames = [];
    this.wirePausedQueue = [];
    this.auditEvents = [];
    this.arrivalRipples = [];
    this.selectedRepoId = null;
    this.inspectorTaskFilter = '';
    this.focusedRepoId = null;
    this.hoveredPoint = null;
    this.lockedPoint = null;
    this.categoryAction = null;
    this.tenantFilter = '';
    this.groupFilter = '';
    this.journalBounds = { earliestEventAt: null, latestEventAt: null, totalStreamEvents: 0 };
    this._cancelHistoryDrain();
    this._historyQueue = [];
    this._historyQueueOffset = 0;
    this._historyStaging.clear();
    this._historyCompletePayload = null;
    this.historyStatus = {
      loading: false,
      phase: 'idle',
      hydratedSinceMs: null,
      hydratedUntilMs: null,
      deliveredCount: 0,
      ingestedCount: 0,
      totalMatched: 0,
      progress: 0,
      truncated: false
    };
    this.revealState = { active: false, startedAtMs: 0, durationMs: 750, generation: 0 };
    this._bumpViewRevision();

    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this._dirty.timeRange = true;
    this._dirty.poi = true;
    this._dirty.wire = true;
    this._dirty.wireFullReset = true;
    this._dirty.audit = true;
    this._dirty.auditFullReset = true;
    this._dirty.selectors = true;
    this._dirty.runtime = true;
    this._dirty.transport = true;
    this._dirty.inspector = true;
    this._dirty.inspectorRebuild = true;
    this.scheduleFlush();
  }

  // ---- Splunk-like History Time Range API ----

  getEffectiveJournalBounds() {
    let earliest = this.journalBounds.earliestEventAt;
    let latest = this.journalBounds.latestEventAt;
    let total = this.journalBounds.totalStreamEvents || 0;

    if (!earliest) {
      for (const s of this.streamsById.values()) {
        const first = s.displayMetrics?.firstActivityAt || s.displayEvents?.[0]?.ingestedAt || null;
        if (first && (!earliest || first < earliest)) earliest = first;
        const last = s.displayMetrics?.lastActivityAt || null;
        if (last && (!latest || last > latest)) latest = last;
      }
    }
    return { earliestEventAt: earliest, latestEventAt: latest, totalStreamEvents: total };
  }

  getTimeWindowBounds(nowMs = Date.now()) {
    return resolveTimeRange(this.timeRange, nowMs, this.getEffectiveJournalBounds());
  }

  getHistoryQueryForCurrentRange(nowMs = Date.now()) {
    const bounds = this.getTimeWindowBounds(nowMs);
    return {
      mode: 'window',
      sinceMs: bounds.querySinceMs,
      untilMs: bounds.queryUntilMs,
      maxHistoryEvents: bounds.isAllTime ? 10_000 : 5_000
    };
  }

  setTimeRange(spec, nowMs = Date.now()) {
    this.timeRange = spec ? { ...spec } : { ...DEFAULT_TIME_RANGE };
    const bounds = this.getTimeWindowBounds(nowMs);
    const needsFetch = needsHistoryHydration(bounds, this.historyStatus);

    this._cancelHistoryDrain();
    this._historyQueue = [];
    this._historyQueueOffset = 0;
    this._historyStaging.clear();
    this._historyCompletePayload = null;

    if (needsFetch) {
      this.historyStatus.loading = true;
      this.historyStatus.phase = 'fetching';
      this.historyStatus.deliveredCount = 0;
      this.historyStatus.ingestedCount = 0;
      this.historyStatus.progress = 0.04;
      this.revealState.active = false;
    } else {
      this.historyStatus.loading = false;
      this.historyStatus.phase = 'revealing';
      this.historyStatus.progress = 1;
      this.triggerReveal(550);
    }

    this._bumpViewRevision();
    this._dirty.timeRange = true;
    this._dirty.telemetry = true;
    if (!needsFetch) {
      this._dirty.structure = true;
      this._dirty.rollups = true;
      this._dirty.poi = true;
      this._dirty.audit = true;
      this._dirty.auditFullReset = true;
      if (this.selectedRepoId) {
        this._dirty.inspector = true;
      }
    }
    this.scheduleFlush();

    return {
      bounds,
      needsFetch,
      historyQuery: {
        mode: 'window',
        sinceMs: bounds.querySinceMs,
        untilMs: bounds.queryUntilMs,
        maxHistoryEvents: bounds.isAllTime ? 10_000 : 5_000
      }
    };
  }

  resetTimeRangeToDefault(nowMs = Date.now()) {
    return this.setTimeRange({ ...DEFAULT_TIME_RANGE }, nowMs);
  }

  _stageHistoryEvent(ev) {
    if (!ev || !ev.repoId) return;
    annotateEventMeta(ev);
    let repoMap = this._historyStaging.get(ev.repoId);
    if (!repoMap) {
      repoMap = new Map();
      this._historyStaging.set(ev.repoId, repoMap);
    }
    repoMap.set(eventDedupeKey(ev), ev);
  }

  _updateHistoryProgress() {
    const estTotal = Math.max(
      this.historyStatus.deliveredCount || 0,
      this.historyStatus.totalMatched || 0,
      this.journalBounds.totalStreamEvents || 0,
      1
    );
    const ratio = Math.min(0.96, Math.max(0.05, (this.historyStatus.ingestedCount || 0) / estTotal));
    this.historyStatus.progress = ratio;
  }

  _scheduleHistoryDrain() {
    if (this._historyDrainRaf !== null) return;
    const step = () => {
      this._historyDrainRaf = null;
      const done = this.drainHistoryStep(this.historyTimeSliceBudgetMs);
      if (!done) {
        this._scheduleHistoryDrain();
      }
    };
    this._historyDrainRaf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(step) : setTimeout(step, 0);
  }

  /**
   * Time-sliced non-blocking drain of queued history.batch events.
   * Respects a strict per-frame millisecond budget (default 3.5ms) so 60fps animations
   * and pointer interactions never stutter while loading large All-Time datasets.
   * Returns true when queue is drained.
   */
  drainHistoryStep(budgetMs = this.historyTimeSliceBudgetMs) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const limitMs = Math.max(0.5, Number.isFinite(budgetMs) ? budgetMs : 3.5);
    let processed = 0;

    while (this._historyQueueOffset < this._historyQueue.length) {
      const sliceEnd = Math.min(this._historyQueue.length, this._historyQueueOffset + 120);
      for (let i = this._historyQueueOffset; i < sliceEnd; i++) {
        this._stageHistoryEvent(this._historyQueue[i]);
      }
      const delta = sliceEnd - this._historyQueueOffset;
      this._historyQueueOffset = sliceEnd;
      this.historyStatus.ingestedCount += delta;
      processed += delta;

      const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
      if (elapsed >= limitMs) break;
    }

    if (this._historyQueueOffset >= this._historyQueue.length) {
      this._historyQueue = [];
      this._historyQueueOffset = 0;
    }

    if (processed > 0) {
      this._updateHistoryProgress();
      this._dirty.timeRange = true;
      this.scheduleFlush();
    }

    if (this._historyQueue.length === 0 && this._historyCompletePayload) {
      this._finalizeHistoryHydration();
      return true;
    }

    return this._historyQueue.length === 0;
  }

  _finalizeHistoryHydration() {
    const payload = this._historyCompletePayload;
    this._historyCompletePayload = null;
    this._cancelHistoryDrain();

    // Flush any remaining queued events (safety net for synchronous callers)
    if (this._historyQueueOffset < this._historyQueue.length) {
      for (let i = this._historyQueueOffset; i < this._historyQueue.length; i++) {
        this._stageHistoryEvent(this._historyQueue[i]);
      }
      this.historyStatus.ingestedCount += this._historyQueue.length - this._historyQueueOffset;
      this._historyQueue = [];
      this._historyQueueOffset = 0;
    }

    // Merge each repo's staged history ONCE (O(N log N) once total, not O(N^2 log N))
    for (const [repoId, stagedMap] of this._historyStaging.entries()) {
      const stream = this.streamsById.get(repoId);
      if (!stream) continue;
      stream.liveEvents = mergeEventHistory(stream.liveEvents, Array.from(stagedMap.values()));
      if (!stream.paused) {
        stream.displayEvents = stream.liveEvents;
      }
      stream.dataRevision = (stream.dataRevision || 0) + 1;
      this._dirty.dirtyRepoIds.add(repoId);
    }
    this._historyStaging.clear();

    if (payload) {
      const prevSince = this.historyStatus.hydratedSinceMs;
      const nextSince =
        typeof payload.sinceMs === 'number' && Number.isFinite(payload.sinceMs) ? payload.sinceMs : 0;
      const nextUntil =
        typeof payload.untilMs === 'number' && Number.isFinite(payload.untilMs) ? payload.untilMs : null;

      this.historyStatus = {
        loading: false,
        phase: 'revealing',
        hydratedSinceMs: prevSince === null ? nextSince : Math.min(prevSince, nextSince),
        hydratedUntilMs:
          nextUntil === null || this.historyStatus.hydratedUntilMs === null
            ? nextUntil === null
              ? null
              : nextUntil
            : Math.max(this.historyStatus.hydratedUntilMs, nextUntil),
        deliveredCount: payload.deliveredCount ?? this.historyStatus.deliveredCount,
        ingestedCount: payload.deliveredCount ?? this.historyStatus.ingestedCount,
        totalMatched: payload.totalMatched ?? 0,
        progress: 1,
        truncated: Boolean(payload.truncated)
      };

      if (payload.journalBounds) {
        this.journalBounds = {
          earliestEventAt: payload.journalBounds.earliestEventAt ?? this.journalBounds.earliestEventAt,
          latestEventAt: payload.journalBounds.latestEventAt ?? this.journalBounds.latestEventAt,
          totalStreamEvents: payload.journalBounds.totalStreamEvents ?? this.journalBounds.totalStreamEvents
        };
      }

      if (Array.isArray(payload.auditEvents) && payload.auditEvents.length > 0) {
        const bySeq = new Map();
        for (const ev of this.auditEvents) bySeq.set(ev.globalSeq, ev);
        for (const ev of payload.auditEvents) bySeq.set(ev.globalSeq, ev);
        this.auditEvents = Array.from(bySeq.values())
          .sort((a, b) => b.globalSeq - a.globalSeq)
          .slice(0, MAX_AUDIT_EVENTS);
        this._dirty.audit = true;
        this._dirty.auditFullReset = true;
      }
    } else {
      this.historyStatus.loading = false;
      this.historyStatus.phase = 'revealing';
      this.historyStatus.progress = 1;
    }

    this._bumpViewRevision();
    this.triggerReveal(750);

    this._dirty.timeRange = true;
    this._dirty.telemetry = true;
    this._dirty.structure = true;
    this._dirty.rollups = true;
    this._dirty.poi = true;
    if (this.selectedRepoId) this._dirty.inspector = true;
    this.scheduleFlush();
  }

  applyHistoryBatch(payload) {
    if (!payload || !Array.isArray(payload.events) || payload.events.length === 0) return;

    this.historyStatus.loading = true;
    this.historyStatus.phase = 'hydrating';
    this.historyStatus.deliveredCount += payload.events.length;

    if (typeof requestAnimationFrame === 'function') {
      // Browser environment: enqueue for strict <= 4ms/frame non-blocking drain (zero DOM jitter)
      for (let i = 0; i < payload.events.length; i++) {
        this._historyQueue.push(payload.events[i]);
      }
      this._updateHistoryProgress();
      this._dirty.timeRange = true;
      this.scheduleFlush();
      this._scheduleHistoryDrain();
    } else {
      // Non-browser / headless unit-test environment: stage immediately
      for (let i = 0; i < payload.events.length; i++) {
        this._stageHistoryEvent(payload.events[i]);
      }
      this.historyStatus.ingestedCount += payload.events.length;
      this._updateHistoryProgress();
      this._dirty.timeRange = true;
      this.scheduleFlush();
    }
  }

  applyHistoryComplete(payload) {
    if (!payload) return;
    this._historyCompletePayload = payload;
    if (typeof requestAnimationFrame !== 'function' || this._historyQueueOffset >= this._historyQueue.length) {
      this._finalizeHistoryHydration();
    } else {
      this._scheduleHistoryDrain();
    }
  }

  // ---- SSE Frame Hydration ----

  applySnapshot(payload, kind = 'snapshot') {
    if (!payload) return;
    this.hydrated = true;
    this.authErrorCode = null;
    this.bridgeSeq = payload.bridgeSeq ?? this.bridgeSeq;
    this.bridgeHash = payload.bridgeHash ?? this.bridgeHash;
    if (payload.actor) this.actor = payload.actor;

    if (payload.journalBounds) {
      this.journalBounds = {
        earliestEventAt: payload.journalBounds.earliestEventAt ?? null,
        latestEventAt: payload.journalBounds.latestEventAt ?? null,
        totalStreamEvents: payload.journalBounds.totalStreamEvents ?? 0
      };
    }

    if (payload.server) {
      this.server = {
        ...this.server,
        devHeaderAuth: Boolean(payload.server.devHeaderAuth),
        localAuthEnabled:
          typeof payload.server.localAuthEnabled === 'boolean'
            ? payload.server.localAuthEnabled
            : this.server.localAuthEnabled,
        localNeedsSetup:
          typeof payload.server.localNeedsSetup === 'boolean'
            ? payload.server.localNeedsSetup
            : this.server.localNeedsSetup,
        localAdminEmail:
          payload.server.localAdminEmail !== undefined
            ? payload.server.localAdminEmail
            : this.server.localAdminEmail,
        googleOAuthEnabled:
          typeof payload.server.googleOAuthEnabled === 'boolean'
            ? payload.server.googleOAuthEnabled
            : this.server.googleOAuthEnabled,
        googleOAuthMode:
          payload.server.googleOAuthMode !== undefined
            ? payload.server.googleOAuthMode
            : this.server.googleOAuthMode,
        googleClientId:
          payload.server.googleClientId !== undefined
            ? payload.server.googleClientId
            : this.server.googleClientId,
        simulatorAvailable: Boolean(payload.server.simulatorAvailable),
        simulatorRunning: Boolean(payload.server.simulatorRunning),
        heartbeatMs: payload.server.heartbeatMs ?? this.server.heartbeatMs
      };
      this._dirty.runtime = true;
    }

    this.tenantsById.clear();
    for (const t of payload.tenants || []) this.tenantsById.set(t.tenantId, t);

    this.groupsById.clear();
    for (const g of payload.groups || []) this.groupsById.set(g.groupId, g);

    if (Array.isArray(payload.principals)) {
      this.principalsById.clear();
      for (const p of payload.principals) this.principalsById.set(p.principalId, p);
    }

    if (Array.isArray(payload.deviceKeys)) {
      this.deviceKeysById.clear();
      for (const dk of payload.deviceKeys) this.deviceKeysById.set(dk.keyId, dk);
    }

    const incomingStreams = new Map();
    const buckets = payload.aggregated?.buckets || [];
    for (const b of buckets) {
      for (const s of b.streams || []) incomingStreams.set(s.repoId, s);
      for (const sg of b.subgroups || []) {
        for (const s of sg.streams || []) incomingStreams.set(s.repoId, s);
      }
    }
    // Also hydrate hidden streams belonging to persistent 'Archived' categories (zero REST polling)
    for (const s of payload.archivedStreams || []) {
      if (s && s.repoId) incomingStreams.set(s.repoId, s);
    }

    const nextStreams = new Map();
    for (const [repoId, incoming] of incomingStreams.entries()) {
      const prev = this.streamsById.get(repoId);
      const mergedEvents = mergeEventHistory(prev?.liveEvents, incoming.recentEvents);
      const mergedAgents = mergeProjectedRecords(prev?.liveAgents, incoming.agents);
      const mergedTasks = mergeProjectedRecords(prev?.liveTaskStreams, incoming.taskStreams);
      const paused = prev ? prev.paused : false;
      nextStreams.set(repoId, {
        ...incoming,
        liveMetrics: incoming.metrics,
        liveEvents: mergedEvents,
        liveAgents: mergedAgents,
        liveTaskStreams: mergedTasks,
        displayMetrics: paused && prev ? prev.displayMetrics : incoming.metrics,
        displayEvents: paused && prev ? prev.displayEvents : mergedEvents,
        displayAgents: paused && prev ? prev.displayAgents : mergedAgents,
        displayTaskStreams: paused && prev ? prev.displayTaskStreams : mergedTasks,
        paused,
        pausedBuffer: paused && prev ? prev.pausedBuffer : [],
        pinned: prev ? prev.pinned : false,
        lastArrivalMs: prev ? prev.lastArrivalMs : 0,
        lastArrivalSeq: prev ? prev.lastArrivalSeq : 0,
        dataRevision: (prev?.dataRevision || 0) + 1
      });
    }
    this.streamsById = nextStreams;
    this._bumpViewRevision();

    if (this.focusedRepoId && !this.streamsById.has(this.focusedRepoId)) {
      this.focusedRepoId = null;
    }

    // Clear stale category or stream maintenance editor if its target entity was archived/removed
    if (this.categoryAction) {
      const act = this.categoryAction;
      if (act.mode === 'create' && !this.tenantsById.has(act.tenantId)) this.categoryAction = null;
      if ((act.mode === 'edit' || act.mode === 'archive') && this.groupsById.get(act.groupId)?.status !== 'active') {
        this.categoryAction = null;
      }
      if (
        (act.mode === 'move-stream' || act.mode === 'merge-stream' || act.mode === 'delete-stream') &&
        !this.streamsById.has(act.repoId)
      ) {
        this.categoryAction = null;
      }
    }

    if (Array.isArray(payload.recentAuditEvents)) {
      const bySeq = new Map();
      for (const ev of this.auditEvents) bySeq.set(ev.globalSeq, ev);
      for (const ev of payload.recentAuditEvents) bySeq.set(ev.globalSeq, ev);
      this.auditEvents = Array.from(bySeq.values())
        .sort((a, b) => b.globalSeq - a.globalSeq)
        .slice(0, MAX_AUDIT_EVENTS);
      this._dirty.audit = true;
      this._dirty.auditFullReset = true;
    }

    if (this.tenantFilter && !this.tenantsById.has(this.tenantFilter)) this.tenantFilter = '';
    if (this.groupFilter && !this.groupsById.has(this.groupFilter)) this.groupFilter = '';

    if (kind === 'resync') {
      this._pushWireFrame({
        id: `resync-${this.bridgeSeq}-${Date.now()}`,
        kind: 'system',
        title: 'sse.resync',
        seq: this.bridgeSeq,
        summary: 'Coalesced authorized projection resync received',
        scope: this.actor?.principalId || 'active-principal',
        meta: `${this.streamsById.size} streams`,
        timestamp: new Date().toISOString(),
        repoId: null
      });
    } else if (kind === 'snapshot' && this.wireFrames.length === 0) {
      this._pushWireFrame({
        id: `snap-${this.bridgeSeq}-${Date.now()}`,
        kind: 'system',
        title: 'sse.snapshot',
        seq: this.bridgeSeq,
        summary: `Hydrated ${this.streamsById.size} distributed stream(s) over SSE`,
        scope: this.actor?.principalId || 'active-principal',
        meta: `seq #${this.bridgeSeq}`,
        timestamp: new Date().toISOString(),
        repoId: null
      });
    }

    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this._dirty.timeRange = true;
    this._dirty.rollups = true;
    this._dirty.poi = true;
    this._dirty.selectors = true;
    this._dirty.settings = true;
    this._dirty.transport = true;
    if (this.selectedRepoId) {
      this._dirty.inspector = true;
      if (!this.streamsById.has(this.selectedRepoId)) {
        this._dirty.inspectorRebuild = true;
      }
    }
    this.scheduleFlush();
  }

  applyStreamGrowth(payload) {
    if (!payload) return true;
    this.bridgeSeq = Math.max(this.bridgeSeq, payload.bridgeSeq || 0);
    if (payload.bridgeHash) this.bridgeHash = payload.bridgeHash;

    const ev = payload.streamEvent;
    const repoId = payload.repoId;
    const stream = this.streamsById.get(repoId);

    // Keep journalBounds fresh on live arrival
    const evTs = ev?.ingestedAt || payload.timestamp || new Date().toISOString();
    if (!this.journalBounds.earliestEventAt || evTs < this.journalBounds.earliestEventAt) {
      this.journalBounds.earliestEventAt = evTs;
    }
    if (!this.journalBounds.latestEventAt || evTs > this.journalBounds.latestEventAt) {
      this.journalBounds.latestEventAt = evTs;
    }
    this.journalBounds.totalStreamEvents = (this.journalBounds.totalStreamEvents || 0) + 1;

    this._pushWireFrame({
      id: `growth-${payload.bridgeSeq}-${payload.bridgeEventId || ''}`,
      kind: 'growth',
      title: ev?.taskStream ? `${ev.type} · ${ev.taskStream.kind}` : ev?.type || 'stream.growth',
      seq: payload.bridgeSeq,
      summary: ev?.summary || 'Stream updated',
      scope: `${payload.tenantName} / ${payload.groupName} / ${payload.repoName || stream?.name || repoId}`,
      meta: `${ev?.harness || 'n1'} · src #${ev?.sourceSeq ?? '?'}`,
      category: ev?.category || 'workspace',
      timestamp: payload.timestamp || new Date().toISOString(),
      repoId
    });

    this._prependAuditEvent({
      globalSeq: payload.bridgeSeq,
      id: payload.bridgeEventId || `ev-${payload.bridgeSeq}`,
      timestamp: payload.timestamp || new Date().toISOString(),
      type: 'stream.event.ingested',
      actorId: payload.actorId || ev?.actor?.id || 'stream',
      tenantId: payload.tenantId,
      groupId: payload.groupId,
      repoId,
      ownerId: payload.ownerId,
      hash: payload.bridgeHash || ''
    });

    if (!stream) return false;

    if (payload.metrics) stream.liveMetrics = payload.metrics;
    if (ev) stream.liveEvents = mergeEventHistory(stream.liveEvents, [ev]);
    if (payload.activeAgent) {
      stream.liveAgents = mergeProjectedRecords(stream.liveAgents, [payload.activeAgent]);
    }
    if (payload.activeTaskStream) {
      stream.liveTaskStreams = mergeProjectedRecords(stream.liveTaskStreams, [payload.activeTaskStream]);
    }

    if (stream.paused) {
      stream.pausedBuffer.push(payload);
      if (stream.pausedBuffer.length > MAX_PAUSED_BUFFER) stream.pausedBuffer.shift();
      this._dirty.dirtyRepoIds.add(repoId);
      if (this.selectedRepoId === repoId) this._dirty.inspector = true;
    } else {
      stream.displayMetrics = stream.liveMetrics;
      stream.displayEvents = stream.liveEvents;
      stream.displayAgents = stream.liveAgents;
      stream.displayTaskStreams = stream.liveTaskStreams;
      stream.dataRevision = (stream.dataRevision || 0) + 1;
      const now = Date.now();
      stream.lastArrivalMs = now;
      stream.lastArrivalSeq = payload.bridgeSeq || 0;
      this._bumpViewRevision();

      // Record visual arrival ripple ONLY when highlight FX toggle is explicitly enabled
      if (this.highlightEffectsEnabled) {
        this.arrivalRipples.push({
          repoId,
          bridgeSeq: payload.bridgeSeq || 0,
          category: ev?.category || 'workspace',
          createdAtMs: now
        });
        if (this.arrivalRipples.length > MAX_ARRIVAL_RIPPLES) {
          this.arrivalRipples.shift();
        }
      }

      this._dirty.dirtyRepoIds.add(repoId);
      this._dirty.telemetry = true;
      this._dirty.rollups = true;
      if (!this.hoveredPoint && !this.lockedPoint) {
        this._dirty.poi = true;
      }
      if (this.selectedRepoId === repoId) this._dirty.inspector = true;
      if (this.sortBy !== 'stable') this._dirty.structure = true;
    }

    this._dirty.transport = true;
    this.scheduleFlush();
    return true;
  }

  applyTopologyChanged(payload) {
    if (!payload) return;
    this.bridgeSeq = Math.max(this.bridgeSeq, payload.bridgeSeq || 0);
    if (payload.bridgeHash) this.bridgeHash = payload.bridgeHash;

    this._pushWireFrame({
      id: `topo-${payload.bridgeSeq}-${payload.bridgeEventId || ''}`,
      kind: 'topology',
      title: payload.type || 'topology.changed',
      seq: payload.bridgeSeq,
      summary: `Topology mutation by ${payload.actorId}`,
      scope: payload.repoId || payload.groupId || payload.tenantId || 'global',
      meta: 'event-sourced',
      timestamp: payload.timestamp || new Date().toISOString(),
      repoId: payload.repoId || null
    });

    this._prependAuditEvent({
      globalSeq: payload.bridgeSeq,
      id: payload.bridgeEventId || `ev-${payload.bridgeSeq}`,
      timestamp: payload.timestamp || new Date().toISOString(),
      type: payload.type || 'topology.changed',
      actorId: payload.actorId || 'system',
      tenantId: payload.tenantId,
      groupId: payload.groupId,
      repoId: payload.repoId,
      ownerId: payload.ownerId,
      hash: payload.bridgeHash || ''
    });

    const mergedSourceId =
      payload.type === 'repo.merged' && typeof payload.payload?.sourceRepoId === 'string'
        ? payload.payload.sourceRepoId
        : null;
    const mergedTargetId =
      payload.type === 'repo.merged'
        ? (typeof payload.payload?.targetRepoId === 'string' ? payload.payload.targetRepoId : payload.repoId) || null
        : null;
    const prevMergedSource = mergedSourceId ? this.streamsById.get(mergedSourceId) : null;

    if (mergedSourceId && mergedTargetId) {
      if (this.selectedRepoId === mergedSourceId) {
        this.selectedRepoId = mergedTargetId;
        this.inspectorTaskFilter = '';
        this._dirty.inspector = true;
        this._dirty.inspectorRebuild = true;
      }
      if (this.focusedRepoId === mergedSourceId) {
        this.focusedRepoId = mergedTargetId;
      }
      if (this.lockedPoint?.repoId === mergedSourceId) {
        this.lockedPoint = null;
      }
    } else if (payload.type === 'repo.archived' && payload.repoId) {
      if (this.selectedRepoId === payload.repoId) {
        this.selectedRepoId = null;
        this.inspectorTaskFilter = '';
        this._dirty.inspector = true;
        this._dirty.inspectorRebuild = true;
      }
      if (this.lockedPoint?.repoId === payload.repoId) {
        this.lockedPoint = null;
      }
    }

    if (payload.snapshot) {
      this.applySnapshot(payload.snapshot, 'topology');
      if (prevMergedSource?.liveEvents?.length && mergedTargetId) {
        const targetStream = this.streamsById.get(mergedTargetId);
        if (targetStream) {
          const remapped = prevMergedSource.liveEvents.map((ev) => ({
            ...ev,
            repoId: mergedTargetId,
            groupId: targetStream.groupId,
            ownerId: targetStream.ownerId
          }));
          targetStream.liveEvents = mergeEventHistory(remapped, targetStream.liveEvents);
          if (!targetStream.paused) {
            targetStream.displayEvents = targetStream.liveEvents;
          }
          targetStream.dataRevision = (targetStream.dataRevision || 0) + 1;
          this._bumpViewRevision();
          this._dirty.dirtyRepoIds.add(mergedTargetId);
          if (this.selectedRepoId === mergedTargetId) {
            this._dirty.inspector = true;
            this._dirty.inspectorRebuild = true;
          }
          this.scheduleFlush();
        }
      }
    } else {
      this._dirty.transport = true;
      this.scheduleFlush();
    }
  }

  applyHeartbeat(payload) {
    if (!payload) return;
    if (typeof payload.bridgeSeq === 'number' && payload.bridgeSeq > this.bridgeSeq) {
      this.bridgeSeq = payload.bridgeSeq;
    }
    if (payload.bridgeHash) this.bridgeHash = payload.bridgeHash;
    if (typeof payload.simulatorRunning === 'boolean' && payload.simulatorRunning !== this.server.simulatorRunning) {
      this.server.simulatorRunning = payload.simulatorRunning;
      this._dirty.runtime = true;
    }
    this._dirty.transport = true;
    this.scheduleFlush();
  }

  applyRuntimeStatus(payload) {
    if (!payload) return;
    if (typeof payload.simulatorAvailable === 'boolean') {
      this.server.simulatorAvailable = payload.simulatorAvailable;
    }
    if (typeof payload.simulatorRunning === 'boolean') {
      this.server.simulatorRunning = payload.simulatorRunning;
    }
    this._dirty.runtime = true;
    this._dirty.transport = true;
    this.scheduleFlush();
  }

  applyIntegrityReport(report) {
    if (!report) return;
    this.lastIntegrityReport = report;
    this._dirty.integrity = true;
    this._pushWireFrame({
      id: `verify-${Date.now()}`,
      kind: 'system',
      title: 'integrity.verified',
      seq: report.headSeq || this.bridgeSeq,
      summary: report.valid
        ? `SHA-256 chain verified across ${report.totalEvents} events (${report.segmentsChecked} seg)`
        : `Integrity violation: ${(report.errors || []).join('; ')}`,
      scope: 'journal',
      meta: report.valid ? 'VALID' : 'ERROR',
      timestamp: report.verifiedAt || new Date().toISOString(),
      repoId: null
    });
    this.scheduleFlush();
  }

  // ---- RBAC Capability Helpers for Category Maintenance Glyphs ----

  canCreateCategory(tenantId) {
    if (!this.actor) return false;
    const tenant = this.tenantsById.get(tenantId);
    if (!tenant || tenant.status !== 'active') return false;
    if (this.actor.isSystemAdmin) return true;
    return tenant.ownerId === this.actor.principalId || tenant.members?.[this.actor.principalId] === 'owner';
  }

  canManageCategory(groupId) {
    if (!this.actor) return false;
    const group = this.groupsById.get(groupId);
    if (!group || group.status !== 'active') return false;
    if (this.canCreateCategory(group.tenantId)) return true;
    return group.members?.[this.actor.principalId] === 'group_owner';
  }

  canRegisterInCategory(groupId) {
    if (!this.actor) return false;
    const group = this.groupsById.get(groupId);
    if (!group || group.status !== 'active') return false;
    if (this.canCreateCategory(group.tenantId)) return true;
    const role = group.members?.[this.actor.principalId];
    return role === 'group_owner' || role === 'collaborator';
  }

  getOwnedTenants() {
    return Array.from(this.tenantsById.values())
      .filter((t) => t.status === 'active' && this.canCreateCategory(t.tenantId))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  isTenantActive(tenantId) {
    const t = this.tenantsById.get(tenantId);
    return !t || t.status === 'active';
  }

  isGroupActive(groupId) {
    const g = this.groupsById.get(groupId);
    if (!g) return true;
    return g.status === 'active' && this.isTenantActive(g.tenantId);
  }

  isArchivedGroup(groupId) {
    const g = this.groupsById.get(groupId);
    return Boolean(g && (g.systemCategory === 'archived' || g.slug === 'archived'));
  }

  getArchivedGroupForTenant(tenantId) {
    if (!this.isTenantActive(tenantId)) return null;
    for (const g of this.groupsById.values()) {
      if (g.tenantId === tenantId && g.status === 'active' && this.isArchivedGroup(g.groupId)) {
        return g;
      }
    }
    return null;
  }

  setShowArchived(enabled) {
    const next = Boolean(enabled);
    if (this.showArchived === next) return;
    this.showArchived = next;
    this._bumpViewRevision();
    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this._dirty.hudChrome = true;
    this._dirty.selectors = true;
    this.scheduleFlush();
  }

  toggleShowArchived() {
    this.setShowArchived(!this.showArchived);
  }

  setSettingsTab(tab) {
    if (!['users', 'tenants', 'categories', 'devices'].includes(tab)) return;
    this.settingsTab = tab;
    this.settingsEdit = null;
    this._dirty.settings = true;
    this.scheduleFlush();
  }

  setSettingsEdit(edit) {
    this.settingsEdit = edit || null;
    this._dirty.settings = true;
    this.scheduleFlush();
  }

  getSiblingCategories(tenantId, excludeGroupId = null) {
    if (!this.isTenantActive(tenantId)) return [];
    return Array.from(this.groupsById.values())
      .filter((g) => g.status === 'active' && g.tenantId === tenantId && g.groupId !== excludeGroupId)
      .sort(
        (a, b) =>
          Number(this.isArchivedGroup(a.groupId)) - Number(this.isArchivedGroup(b.groupId)) ||
          a.name.localeCompare(b.name)
      );
  }

  getMoveTargetCategories(stream) {
    if (!stream || !stream.effectiveAuthority?.canManageRepo) return [];
    return this.getSiblingCategories(stream.tenantId, stream.groupId).filter(
      (g) => this.canRegisterInCategory(g.groupId) || this.isArchivedGroup(g.groupId)
    );
  }

  getMergeTargetStreams(stream) {
    if (!stream || !stream.effectiveAuthority?.canManageRepo) return [];
    const srcNameLower = String(stream.name || '').trim().toLowerCase();
    return Array.from(this.streamsById.values())
      .filter(
        (candidate) =>
          candidate.repoId !== stream.repoId &&
          candidate.tenantId === stream.tenantId &&
          candidate.status !== 'archived' &&
          Boolean(candidate.effectiveAuthority?.canManageRepo)
      )
      .sort((a, b) => {
        const aSameName = Number(String(a.name || '').trim().toLowerCase() === srcNameLower);
        const bSameName = Number(String(b.name || '').trim().toLowerCase() === srcNameLower);
        if (bSameName !== aSameName) return bSameName - aSameName;
        return (
          a.name.localeCompare(b.name) ||
          (a.groupName || '').localeCompare(b.groupName || '') ||
          a.repoId.localeCompare(b.repoId)
        );
      });
  }

  setCategoryAction(action) {
    const same =
      action &&
      this.categoryAction &&
      action.mode === this.categoryAction.mode &&
      action.tenantId === this.categoryAction.tenantId &&
      action.groupId === this.categoryAction.groupId &&
      action.repoId === this.categoryAction.repoId;
    this.categoryAction = same ? null : action || null;
    if (this.categoryAction && this.dashboardCollapsed) {
      this.dashboardCollapsed = false;
      this._dirty.hudChrome = true;
    }
    this._dirty.structure = true;
    this.scheduleFlush();
  }

  showCategoryNotice(message, isError = false) {
    if (this._noticeTimer) {
      clearTimeout(this._noticeTimer);
      this._noticeTimer = null;
    }
    this.categoryNotice = { message, isError, id: Date.now() };
    this._dirty.categoryNotice = true;
    this.scheduleFlush();
    this._noticeTimer = setTimeout(() => {
      this._noticeTimer = null;
      this.categoryNotice = null;
      this._dirty.categoryNotice = true;
      this.scheduleFlush();
    }, isError ? 5500 : 3200);
  }

  // ---- Subtasks & Subprocesses UI Expansion ----

  isStreamTasksExpanded(repoId, hasActiveTasks = false) {
    if (this.expandedTaskRepos.has(repoId)) return true;
    if (this.collapsedTaskRepos.has(repoId)) return false;
    return Boolean(hasActiveTasks);
  }

  toggleStreamTasksExpanded(repoId, currentlyExpanded) {
    if (currentlyExpanded) {
      this.expandedTaskRepos.delete(repoId);
      this.collapsedTaskRepos.add(repoId);
    } else {
      this.collapsedTaskRepos.delete(repoId);
      this.expandedTaskRepos.add(repoId);
    }
    this._dirty.dirtyRepoIds.add(repoId);
    this._dirty.structure = true;
    this.scheduleFlush();
  }

  // ---- Pure Client-Side Controls (0ms, zero HTTP requests) ----

  setHighlightEffects(enabled) {
    this.highlightEffectsEnabled = Boolean(enabled);
    if (!this.highlightEffectsEnabled) {
      this.arrivalRipples = [];
    }
    this._dirty.hudChrome = true;
    this.scheduleFlush();
  }

  toggleHighlightEffects() {
    this.setHighlightEffects(!this.highlightEffectsEnabled);
  }

  setDashboardCollapsed(collapsed) {
    this.dashboardCollapsed = Boolean(collapsed);
    this._dirty.hudChrome = true;
    this.scheduleFlush();
  }

  toggleDashboardCollapsed() {
    this.setDashboardCollapsed(!this.dashboardCollapsed);
  }

  setFocusedRepo(repoId) {
    this.focusedRepoId = this.focusedRepoId === repoId ? null : repoId || null;
    // Always unlock stale point pin on stream focus so live TIP events on the focused stream update in real time
    this.lockedPoint = null;
    this._dirty.poi = true;
    this._dirty.structure = true;
    this.scheduleFlush();
  }

  setHoveredRepo(repoId) {
    const next = repoId || null;
    if (this.hoveredRepoId === next) return;
    const prev = this.hoveredRepoId;
    this.hoveredRepoId = next;
    if (prev) this._dirty.dirtyRepoIds.add(prev);
    if (next) this._dirty.dirtyRepoIds.add(next);
    this.scheduleFlush();
  }

  setHoveredPoint(point) {
    const prevKey = this.hoveredPoint
      ? `${this.hoveredPoint.repoId}:${this.hoveredPoint.event?.bridgeSeq || 0}`
      : '';
    const nextKey = point ? `${point.repoId}:${point.event?.bridgeSeq || 0}` : '';
    if (prevKey === nextKey) return;
    this.hoveredPoint = point;
    this._dirty.poi = true;
    this.scheduleFlush();
  }

  setLockedPoint(point) {
    this.lockedPoint = point;
    this.focusedRepoId = point ? point.repoId : null;
    this._dirty.poi = true;
    this._dirty.structure = true;
    this.scheduleFlush();
  }

  toggleBlade(blade) {
    this.activeBlade = this.activeBlade === blade ? null : blade;
    this._dirty.hudChrome = true;
    this.scheduleFlush();
  }

  setGroupBy(groupBy) {
    if (groupBy !== 'tenant' && groupBy !== 'group' && groupBy !== 'owner') return;
    if (this.groupBy === groupBy) return;
    this.groupBy = groupBy;
    this._bumpViewRevision();
    this._dirty.structure = true;
    this.scheduleFlush();
  }

  setSortBy(sortBy) {
    if (!['stable', 'velocity', 'recent', 'events'].includes(sortBy)) return;
    if (this.sortBy === sortBy) return;
    this.sortBy = sortBy;
    this._bumpViewRevision();
    this._dirty.structure = true;
    this.scheduleFlush();
  }

  setTenantFilter(tenantId) {
    this.tenantFilter = tenantId || '';
    if (this.groupFilter) {
      const grp = this.groupsById.get(this.groupFilter);
      if (this.tenantFilter && grp && grp.tenantId !== this.tenantFilter) {
        this.groupFilter = '';
      }
    }
    this._bumpViewRevision();
    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this._dirty.selectors = true;
    this.scheduleFlush();
  }

  setGroupFilter(groupId) {
    this.groupFilter = groupId || '';
    this._bumpViewRevision();
    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this.scheduleFlush();
  }

  setStatusFilter(status) {
    this.statusFilter = status || 'all';
    this._bumpViewRevision();
    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this.scheduleFlush();
  }

  setSearch(search) {
    this.search = search || '';
    this._bumpViewRevision();
    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this.scheduleFlush();
  }

  toggleBucketCollapse(bucketKey) {
    if (this.collapsedBuckets.has(bucketKey)) {
      this.collapsedBuckets.delete(bucketKey);
    } else {
      this.collapsedBuckets.add(bucketKey);
    }
    this._bumpViewRevision();
    this._dirty.structure = true;
    this.scheduleFlush();
  }

  toggleStreamPause(repoId) {
    const stream = this.streamsById.get(repoId);
    if (!stream) return;
    stream.paused = !stream.paused;
    if (!stream.paused) {
      stream.displayMetrics = stream.liveMetrics;
      stream.displayEvents = stream.liveEvents;
      stream.displayAgents = stream.liveAgents;
      stream.displayTaskStreams = stream.liveTaskStreams;
      stream.pausedBuffer = [];
      stream.lastArrivalMs = Date.now();
    }
    stream.dataRevision = (stream.dataRevision || 0) + 1;
    this._bumpViewRevision();
    this._dirty.dirtyRepoIds.add(repoId);
    this._dirty.telemetry = true;
    this._dirty.rollups = true;
    if (this.selectedRepoId === repoId) this._dirty.inspector = true;
    this.scheduleFlush();
  }

  toggleStreamPin(repoId) {
    const stream = this.streamsById.get(repoId);
    if (!stream) return;
    stream.pinned = !stream.pinned;
    this.setFocusedRepo(stream.pinned ? repoId : null);
  }

  selectStream(repoId, taskStreamId = '') {
    this.selectedRepoId = repoId;
    this.inspectorCategoryFilter = 'all';
    this.inspectorTaskFilter = taskStreamId || '';
    this._dirty.inspector = true;
    this._dirty.inspectorRebuild = true;
    this.scheduleFlush();
  }

  closeInspector() {
    this.selectedRepoId = null;
    this.inspectorTaskFilter = '';
    this._dirty.inspector = true;
    this._dirty.inspectorRebuild = true;
    this.scheduleFlush();
  }

  setInspectorCategoryFilter(category) {
    this.inspectorCategoryFilter = category || 'all';
    this._dirty.inspector = true;
    this.scheduleFlush();
  }

  setInspectorTaskFilter(taskStreamId) {
    this.inspectorTaskFilter = this.inspectorTaskFilter === taskStreamId ? '' : taskStreamId || '';
    this._dirty.inspector = true;
    this.scheduleFlush();
  }

  toggleWirePause() {
    this.wirePaused = !this.wirePaused;
    if (!this.wirePaused && this.wirePausedQueue.length > 0) {
      for (const frame of this.wirePausedQueue) {
        this.wireFrames.unshift(frame);
      }
      this.wirePausedQueue = [];
      if (this.wireFrames.length > MAX_WIRE_FRAMES) {
        this.wireFrames.length = MAX_WIRE_FRAMES;
      }
      this._dirty.wireFullReset = true;
    }
    this._dirty.wire = true;
    this.scheduleFlush();
  }

  setWireFilter(filter) {
    this.wireFilter = filter || 'all';
    this._dirty.wire = true;
    this._dirty.wireFullReset = true;
    this.scheduleFlush();
  }

  clearWire() {
    this.wireFrames = [];
    this.wirePausedQueue = [];
    this._dirty.wire = true;
    this._dirty.wireFullReset = true;
    this.scheduleFlush();
  }

  _pushWireFrame(frame) {
    if (this.wirePaused) {
      this.wirePausedQueue.push(frame);
      if (this.wirePausedQueue.length > MAX_WIRE_FRAMES) {
        this.wirePausedQueue.shift();
      }
      this._dirty.wire = true;
      return;
    }
    this.wireFrames.unshift(frame);
    if (this.wireFrames.length > MAX_WIRE_FRAMES) {
      this.wireFrames.length = MAX_WIRE_FRAMES;
    }
    this._dirty.wire = true;
  }

  _prependAuditEvent(ev) {
    if (!ev || !ev.globalSeq) return;
    if (this.auditEvents.some((a) => a.globalSeq === ev.globalSeq)) return;
    this.auditEvents.unshift(ev);
    if (this.auditEvents.length > MAX_AUDIT_EVENTS) {
      this.auditEvents.length = MAX_AUDIT_EVENTS;
    }
    this._dirty.audit = true;
  }

  _sortStreams(streams) {
    const list = [...streams];
    if (this.sortBy === 'velocity') {
      list.sort(
        (a, b) =>
          ((b.windowMetrics?.eventsPerMinute ?? b.displayMetrics.eventsPerMinute) || 0) -
            ((a.windowMetrics?.eventsPerMinute ?? a.displayMetrics.eventsPerMinute) || 0) ||
          a.name.localeCompare(b.name)
      );
    } else if (this.sortBy === 'recent') {
      list.sort((a, b) => {
        const ta = a.windowMetrics?.lastActivityAt || a.displayMetrics.lastActivityAt || '';
        const tb = b.windowMetrics?.lastActivityAt || b.displayMetrics.lastActivityAt || '';
        if (ta !== tb) return tb.localeCompare(ta);
        return a.name.localeCompare(b.name);
      });
    } else if (this.sortBy === 'events') {
      list.sort(
        (a, b) =>
          ((b.windowMetrics?.totalEvents ?? b.displayMetrics.totalEvents) || 0) -
            ((a.windowMetrics?.totalEvents ?? a.displayMetrics.totalEvents) || 0) ||
          a.name.localeCompare(b.name)
      );
    } else {
      list.sort((a, b) => a.name.localeCompare(b.name) || a.repoId.localeCompare(b.repoId));
    }
    return list;
  }

  getStreamWindowSnapshot(stream, nowMs = Date.now()) {
    const bounds = this.getTimeWindowBounds(nowMs);
    const events = stream?.displayEvents || [];
    const windowEvents = bounds.isAllTime && bounds.isLive
      ? events
      : bounds.isLive
        ? events.filter((ev) => {
            const ts = getEventTimestampMs(ev);
            return Number.isFinite(ts) && ts >= bounds.startMs;
          })
        : events.filter((ev) => {
            const ts = getEventTimestampMs(ev);
            return Number.isFinite(ts) && ts >= bounds.startMs && ts <= bounds.endMs;
          });
    const windowTasks = deriveWindowTasks(stream, windowEvents, bounds);
    const windowMetrics = computeStreamWindowMetrics(
      stream,
      windowEvents,
      windowTasks,
      bounds,
      this.historyStatus.truncated
    );
    return { bounds, windowEvents, windowTasks, windowMetrics };
  }

  /**
   * Memoized view accessor for 60fps Canvas & DOM rendering.
   * Reuses the last computed view when `this._viewRevision` has not changed and the time window
   * has not shifted meaningfully (0 recomputations for fixed/all-time ranges; at most 2Hz for rolling).
   */
  getCachedView(nowMs = Date.now()) {
    const halfSec = Math.floor(nowMs / 500);
    if (
      this._viewCache &&
      this._viewCache.revision === this._viewRevision &&
      this._viewCache.halfSec === halfSec
    ) {
      return this._viewCache.view;
    }
    const bounds = this.getTimeWindowBounds(nowMs);
    const windowKey =
      bounds.isAllTime && bounds.isLive
        ? `all-live:${Math.floor(nowMs / 1000)}`
        : bounds.isLive
          ? `live:${halfSec}`
          : `fixed:${bounds.startMs}:${bounds.endMs}`;
    if (
      this._viewCache &&
      this._viewCache.revision === this._viewRevision &&
      this._viewCache.windowKey === windowKey
    ) {
      this._viewCache.halfSec = halfSec;
      return this._viewCache.view;
    }
    const view = this.computeView(nowMs);
    this._viewCache = {
      revision: this._viewRevision,
      halfSec,
      windowKey,
      view
    };
    return view;
  }

  computeView(nowMs = Date.now()) {
    const bounds = this.getTimeWindowBounds(nowMs);
    const needle = this.search.trim().toLowerCase();
    const visibleStreams = [];
    const showArchivedNow =
      this.showArchived || Boolean(this.groupFilter && this.isArchivedGroup(this.groupFilter));
    let archivedStreamCount = 0;

    for (const stream of this.streamsById.values()) {
      if (stream.status === 'archived') continue;
      if (!this.isTenantActive(stream.tenantId) || !this.isGroupActive(stream.groupId)) continue;
      if (this.tenantFilter && stream.tenantId !== this.tenantFilter) continue;
      const inArchivedCategory = this.isArchivedGroup(stream.groupId);
      if (inArchivedCategory) {
        archivedStreamCount += 1;
        if (!showArchivedNow) continue;
      }
      if (this.groupFilter && stream.groupId !== this.groupFilter) continue;

      const status = computeActivityStatus(stream.displayMetrics.lastActivityAt, nowMs);
      if (this.statusFilter === 'hot' && status !== 'hot') continue;
      if (this.statusFilter === 'active' && status !== 'hot' && status !== 'active') continue;
      if (this.statusFilter === 'idle' && status !== 'idle' && status !== 'dormant') continue;

      const windowEvents =
        bounds.isAllTime && bounds.isLive
          ? stream.displayEvents || []
          : bounds.isLive
            ? (stream.displayEvents || []).filter((ev) => {
                const ts = getEventTimestampMs(ev);
                return Number.isFinite(ts) && ts >= bounds.startMs;
              })
            : (stream.displayEvents || []).filter((ev) => {
                const ts = getEventTimestampMs(ev);
                return Number.isFinite(ts) && ts >= bounds.startMs && ts <= bounds.endMs;
              });
      const windowTasks = deriveWindowTasks(stream, windowEvents, bounds);
      const windowMetrics = computeStreamWindowMetrics(
        stream,
        windowEvents,
        windowTasks,
        bounds,
        this.historyStatus.truncated
      );

      if (needle) {
        const harnesses = Object.keys(windowMetrics.harnesses || {}).join(' ');
        const latestSummary = windowEvents[windowEvents.length - 1]?.summary || '';
        const taskText = windowTasks.flat.map((t) => `${t.title} ${t.agentName} ${t.command || ''}`).join(' ');
        const hay =
          `${stream.name} ${stream.slug} ${stream.tenantName} ${stream.groupName} ${stream.ownerDisplayName} ${stream.ownerId} ${(stream.tags || []).join(' ')} ${harnesses} ${latestSummary} ${taskText}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }

      visibleStreams.push({
        ...stream,
        isArchivedStream: inArchivedCategory,
        windowEvents,
        windowTasks,
        windowMetrics
      });
    }

    const sortedVisible = this._sortStreams(visibleStreams);

    const seenTenants = new Set();
    const seenGroups = new Set();
    const seenOwners = new Set();
    for (const s of sortedVisible) {
      seenTenants.add(s.tenantId);
      seenGroups.add(s.groupId);
      seenOwners.add(s.ownerId);
    }

    const buckets = [];
    const noNarrowStreamFilter = !needle && this.statusFilter === 'all';

    if (this.groupBy === 'tenant') {
      const tenantIds = new Set(seenTenants);
      if (noNarrowStreamFilter && !this.groupFilter) {
        for (const t of this.tenantsById.values()) {
          if (t.status !== 'active') continue;
          if (this.tenantFilter && t.tenantId !== this.tenantFilter) continue;
          tenantIds.add(t.tenantId);
          seenTenants.add(t.tenantId);
        }
      }

      for (const tenantId of tenantIds) {
        const tenant = this.tenantsById.get(tenantId);
        if (tenant && tenant.status !== 'active') continue;
        const tenantStreams = sortedVisible.filter((s) => s.tenantId === tenantId);
        const groupIds = new Set(tenantStreams.map((s) => s.groupId));
        if (noNarrowStreamFilter) {
          for (const g of this.groupsById.values()) {
            if (g.tenantId === tenantId && g.status === 'active') {
              if (!showArchivedNow && this.isArchivedGroup(g.groupId)) continue;
              if (!this.groupFilter || this.groupFilter === g.groupId) {
                groupIds.add(g.groupId);
                seenGroups.add(g.groupId);
              }
            }
          }
        }

        const subgroups = Array.from(groupIds)
          .map((gid) => {
            const g = this.groupsById.get(gid);
            if (g && g.status !== 'active') return null;
            const gStreams = tenantStreams.filter((s) => s.groupId === gid);
            return {
              groupId: gid,
              tenantId,
              name: g?.name || gStreams[0]?.groupName || gid,
              slug: g?.slug || gStreams[0]?.groupSlug || gid,
              description: g?.description || '',
              isSystemArchived: this.isArchivedGroup(gid),
              members: g?.members || {},
              rollup: computeRollup(gStreams, nowMs),
              streams: gStreams
            };
          })
          .filter(Boolean)
          .sort(
            (a, b) =>
              Number(a.isSystemArchived) - Number(b.isSystemArchived) || a.name.localeCompare(b.name)
          );

        const ownerName =
          (tenant && this.principalsById.get(tenant.ownerId)?.displayName) ||
          tenant?.ownerId ||
          '—';

        buckets.push({
          key: `tenant:${tenantId}`,
          groupBy: 'tenant',
          label: tenant?.name || tenantStreams[0]?.tenantName || tenantId,
          subtitle: tenant ? `${tenant.slug} · ${ownerName}` : tenantId,
          tenantId,
          roles: tenant?.members || {},
          rollup: computeRollup(tenantStreams, nowMs),
          subgroups,
          streams: tenantStreams
        });
      }
    } else if (this.groupBy === 'group') {
      const groupIds = new Set(seenGroups);
      if (noNarrowStreamFilter) {
        for (const g of this.groupsById.values()) {
          if (g.status !== 'active' || !this.isTenantActive(g.tenantId)) continue;
          if (!showArchivedNow && this.isArchivedGroup(g.groupId)) continue;
          if (this.tenantFilter && g.tenantId !== this.tenantFilter) continue;
          if (this.groupFilter && g.groupId !== this.groupFilter) continue;
          groupIds.add(g.groupId);
          seenGroups.add(g.groupId);
          seenTenants.add(g.tenantId);
        }
      }

      for (const gid of groupIds) {
        const g = this.groupsById.get(gid);
        if (g && (g.status !== 'active' || !this.isTenantActive(g.tenantId))) continue;
        const tenant = g ? this.tenantsById.get(g.tenantId) : null;
        const gStreams = sortedVisible.filter((s) => s.groupId === gid);
        buckets.push({
          key: `group:${gid}`,
          groupBy: 'group',
          label: g?.name || gStreams[0]?.groupName || gid,
          subtitle: `${tenant?.name || gStreams[0]?.tenantName || g?.tenantId || ''} / ${g?.slug || gid}`,
          description: g?.description || '',
          slug: g?.slug || gid,
          isSystemArchived: this.isArchivedGroup(gid),
          tenantId: g?.tenantId,
          groupId: gid,
          roles: g?.members || {},
          rollup: computeRollup(gStreams, nowMs),
          streams: gStreams
        });
      }
    } else {
      for (const ownerId of seenOwners) {
        const oStreams = sortedVisible.filter((s) => s.ownerId === ownerId);
        const ownerDisplay =
          this.principalsById.get(ownerId)?.displayName || oStreams[0]?.ownerDisplayName || ownerId;
        const tenantNames = Array.from(new Set(oStreams.map((s) => s.tenantName)));
        buckets.push({
          key: `owner:${ownerId}`,
          groupBy: 'owner',
          label: ownerDisplay,
          subtitle: `${ownerId} · ${tenantNames.join(', ')}`,
          ownerId,
          rollup: computeRollup(oStreams, nowMs),
          streams: oStreams
        });
      }
    }

    buckets.sort(
      (a, b) =>
        Number(Boolean(a.isSystemArchived)) - Number(Boolean(b.isSystemArchived)) ||
        a.label.localeCompare(b.label)
    );

    const overallRollup = computeRollup(sortedVisible, nowMs);

    return {
      bridgeSeq: this.bridgeSeq,
      bridgeHash: this.bridgeHash,
      groupBy: this.groupBy,
      timeWindow: bounds,
      showArchived: this.showArchived,
      archivedStreamCount,
      visibleStreams: sortedVisible,
      totals: {
        ...overallRollup,
        tenantCount: seenTenants.size,
        groupCount: seenGroups.size,
        ownerCount: seenOwners.size
      },
      buckets
    };
  }

  getAlignedSparklineSeries(stream, nowMs = Date.now()) {
    return alignGrowthSeries(stream.displayMetrics?.growthSeries, nowMs);
  }

  /**
   * Returns 12 evenly spaced time buckets across the active Splunk History window
   * (`[bounds.startMs, bounds.endMs]`) with upwards size (bytes) and downwards latency (ms).
   */
  getAlignedTelemetryBars(stream, nowMs = Date.now()) {
    const bounds = this.getTimeWindowBounds(nowMs);
    const count = 12;
    const spanMs = Math.max(12_000, bounds.endMs - bounds.startMs);
    const bucketMs = spanMs / count;
    const startMs = bounds.startMs;

    const buckets = Array.from({ length: count }, (_, idx) => ({
      bucketStartMs: Math.floor(startMs + idx * bucketMs),
      sizeBytes: 0,
      latencySum: 0,
      latencyCount: 0,
      latencyMs: 0
    }));

    const events = stream?.windowEvents || stream?.displayEvents || [];
    for (const ev of events) {
      const ts = getEventTimestampMs(ev);
      if (!Number.isFinite(ts) || ts < startMs || (!bounds.isLive && ts > bounds.endMs + 1000)) continue;
      const idx = Math.min(count - 1, Math.max(0, Math.floor((ts - startMs) / bucketMs)));
      const b = buckets[idx];
      const sz = ev.totalBytes || ev.payloadBytes || 0;
      const lat = computeEventLatencyMs(ev);
      if (sz > b.sizeBytes) b.sizeBytes = sz;
      if (lat > 0) {
        b.latencySum += lat;
        b.latencyCount++;
      }
    }

    for (const b of buckets) {
      b.latencyMs = b.latencyCount > 0 ? Math.round(b.latencySum / b.latencyCount) : 0;
    }
    return buckets;
  }

  getStreamAvgLatencyMs(stream, nowMs = Date.now()) {
    if (stream?.windowMetrics && typeof stream.windowMetrics.avgLatencyMs === 'number') {
      return stream.windowMetrics.avgLatencyMs;
    }
    const snap = this.getStreamWindowSnapshot(stream, nowMs);
    return snap.windowMetrics.avgLatencyMs || 0;
  }

  getWindowAuditEvents(nowMs = Date.now()) {
    const bounds = this.getTimeWindowBounds(nowMs);
    if (bounds.isAllTime && bounds.isLive) return this.auditEvents;
    return this.auditEvents.filter((ev) => {
      const ts = Date.parse(ev.timestamp || '');
      if (!Number.isFinite(ts)) return true;
      return bounds.isLive ? ts >= bounds.startMs : ts >= bounds.startMs && ts <= bounds.endMs;
    });
  }
}
