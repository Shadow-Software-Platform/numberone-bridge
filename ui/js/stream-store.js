import { CATEGORY_ORDER } from './formatters.js';

const BUCKET_WINDOW_MS = 10_000;
const BUCKET_COUNT = 24;
const MAX_EVENTS_PER_STREAM = 150;
const MAX_PAUSED_BUFFER = 250;
const MAX_WIRE_FRAMES = 200;
const MAX_AUDIT_EVENTS = 120;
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

function computeRollup(streams, nowMs) {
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
  let lastActivityAt = null;
  let latencySum = 0;
  let latencyCount = 0;

  for (const s of streams) {
    const m = s.displayMetrics;
    const status = computeActivityStatus(m.lastActivityAt, nowMs);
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

    for (const ev of (s.displayEvents || []).slice(-16)) {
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

  return {
    streamCount: streams.length,
    hotStreamCount,
    activeStreamCount,
    totalEvents,
    totalBytes,
    eventsPerMinute: Math.round(eventsPerMinute * 100) / 100,
    bytesPerMinute: Math.round(bytesPerMinute),
    avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
    verifiedChainCount,
    lessonsCount,
    decisionsCount,
    directivesCount,
    openIssuesCount,
    crashesCount,
    partySessionsCount,
    topHarnesses,
    categoryTotals,
    growthSeries: mergeGrowthSeries(streams, nowMs),
    lastActivityAt
  };
}

export function computeEventLatencyMs(ev) {
  if (!ev) return 0;
  if (typeof ev.latencyMs === 'number' && Number.isFinite(ev.latencyMs)) {
    return Math.max(0, Math.round(ev.latencyMs));
  }
  const ing = Date.parse(ev.ingestedAt || '');
  const src = Date.parse(ev.sourceTimestamp || '');
  if (Number.isFinite(ing) && Number.isFinite(src)) {
    return Math.max(0, Math.min(60_000, Math.round(ing - src)));
  }
  return 0;
}

function mergeEventHistory(existing, incoming) {
  const byKey = new Map();
  for (const ev of existing || []) {
    const key = ev.bridgeSeq ? `b:${ev.bridgeSeq}` : `s:${ev.sourceEventId || ev.sourceSeq}`;
    byKey.set(key, ev);
  }
  for (const ev of incoming || []) {
    if (!ev) continue;
    const key = ev.bridgeSeq ? `b:${ev.bridgeSeq}` : `s:${ev.sourceEventId || ev.sourceSeq}`;
    byKey.set(key, ev);
  }
  const list = Array.from(byKey.values());
  list.sort((a, b) => (a.bridgeSeq || 0) - (b.bridgeSeq || 0) || (a.sourceSeq || 0) - (b.sourceSeq || 0));
  if (list.length > MAX_EVENTS_PER_STREAM) {
    return list.slice(list.length - MAX_EVENTS_PER_STREAM);
  }
  return list;
}

/**
 * Pure client-side reactive CQRS read model & per-stream demultiplexer.
 * Hydrated and updated 100% by SSE frames, with requestAnimationFrame coalescing
 * and Karen HUD stage state (point-of-interest lock, arrival FX toggle default OFF,
 * collapsible Tenant dashboard).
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

    // View & filter preferences (100% client-side, 0ms latency, zero SSE reconnects)
    this.groupBy = 'tenant'; // 'tenant' | 'group' | 'owner'
    this.sortBy = 'stable'; // 'stable' | 'velocity' | 'recent' | 'events'
    this.tenantFilter = '';
    this.groupFilter = '';
    this.statusFilter = 'all'; // 'all' | 'hot' | 'active' | 'idle'
    this.search = '';

    // Session & runtime state hydrated from SSE
    this.hydrated = false;
    this.bridgeSeq = 0;
    this.bridgeHash = '';
    this.actor = null;
    this.server = {
      devHeaderAuth: false,
      simulatorAvailable: false,
      simulatorRunning: false,
      heartbeatMs: 15000
    };

    // Normalized entities
    this.tenantsById = new Map();
    this.groupsById = new Map();
    this.principalsById = new Map();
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
      this.scheduleFlush();
    }, 1000);
  }

  stopClock() {
    if (this._clockTimer) {
      clearInterval(this._clockTimer);
      this._clockTimer = null;
    }
    if (this._rafId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this._rafId);
      } else {
        clearTimeout(this._rafId);
      }
      this._rafId = null;
    }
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
    this.scheduleFlush();
  }

  resetForPrincipalSwitch() {
    this.hydrated = false;
    this.bridgeSeq = 0;
    this.bridgeHash = '';
    this.tenantsById.clear();
    this.groupsById.clear();
    this.streamsById.clear();
    this.wireFrames = [];
    this.wirePausedQueue = [];
    this.auditEvents = [];
    this.arrivalRipples = [];
    this.selectedRepoId = null;
    this.focusedRepoId = null;
    this.hoveredPoint = null;
    this.lockedPoint = null;
    this.tenantFilter = '';
    this.groupFilter = '';

    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this._dirty.poi = true;
    this._dirty.wire = true;
    this._dirty.wireFullReset = true;
    this._dirty.audit = true;
    this._dirty.auditFullReset = true;
    this._dirty.selectors = true;
    this._dirty.inspector = true;
    this._dirty.inspectorRebuild = true;
    this.scheduleFlush();
  }

  applySnapshot(payload, kind = 'snapshot') {
    if (!payload) return;
    this.hydrated = true;
    this.bridgeSeq = payload.bridgeSeq ?? this.bridgeSeq;
    this.bridgeHash = payload.bridgeHash ?? this.bridgeHash;
    if (payload.actor) this.actor = payload.actor;

    if (payload.server) {
      this.server = {
        ...this.server,
        devHeaderAuth: Boolean(payload.server.devHeaderAuth),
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

    const incomingStreams = new Map();
    const buckets = payload.aggregated?.buckets || [];
    for (const b of buckets) {
      for (const s of b.streams || []) incomingStreams.set(s.repoId, s);
      for (const sg of b.subgroups || []) {
        for (const s of sg.streams || []) incomingStreams.set(s.repoId, s);
      }
    }

    const nextStreams = new Map();
    for (const [repoId, incoming] of incomingStreams.entries()) {
      const prev = this.streamsById.get(repoId);
      const mergedEvents = mergeEventHistory(prev?.liveEvents, incoming.recentEvents);
      const paused = prev ? prev.paused : false;
      nextStreams.set(repoId, {
        ...incoming,
        liveMetrics: incoming.metrics,
        liveEvents: mergedEvents,
        displayMetrics: paused && prev ? prev.displayMetrics : incoming.metrics,
        displayEvents: paused && prev ? prev.displayEvents : mergedEvents,
        paused,
        pausedBuffer: paused && prev ? prev.pausedBuffer : [],
        pinned: prev ? prev.pinned : false,
        lastArrivalMs: prev ? prev.lastArrivalMs : 0,
        lastArrivalSeq: prev ? prev.lastArrivalSeq : 0
      });
    }
    this.streamsById = nextStreams;

    if (this.focusedRepoId && !this.streamsById.has(this.focusedRepoId)) {
      this.focusedRepoId = null;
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
    this._dirty.rollups = true;
    this._dirty.poi = true;
    this._dirty.selectors = true;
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

    this._pushWireFrame({
      id: `growth-${payload.bridgeSeq}-${payload.bridgeEventId || ''}`,
      kind: 'growth',
      title: ev?.type || 'stream.growth',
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

    if (stream.paused) {
      stream.pausedBuffer.push(payload);
      if (stream.pausedBuffer.length > MAX_PAUSED_BUFFER) stream.pausedBuffer.shift();
      this._dirty.dirtyRepoIds.add(repoId);
      if (this.selectedRepoId === repoId) this._dirty.inspector = true;
    } else {
      stream.displayMetrics = stream.liveMetrics;
      stream.displayEvents = stream.liveEvents;
      const now = Date.now();
      stream.lastArrivalMs = now;
      stream.lastArrivalSeq = payload.bridgeSeq || 0;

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

    if (payload.snapshot) {
      this.applySnapshot(payload.snapshot, 'topology');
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
    if (this.focusedRepoId) {
      const s = this.streamsById.get(this.focusedRepoId);
      const latest = s?.displayEvents?.[s.displayEvents.length - 1] || null;
      this.lockedPoint = latest ? { repoId: this.focusedRepoId, event: latest } : null;
    } else {
      this.lockedPoint = null;
    }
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
    this._dirty.structure = true;
    this.scheduleFlush();
  }

  setSortBy(sortBy) {
    if (!['stable', 'velocity', 'recent', 'events'].includes(sortBy)) return;
    if (this.sortBy === sortBy) return;
    this.sortBy = sortBy;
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
    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this._dirty.selectors = true;
    this.scheduleFlush();
  }

  setGroupFilter(groupId) {
    this.groupFilter = groupId || '';
    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this.scheduleFlush();
  }

  setStatusFilter(status) {
    this.statusFilter = status || 'all';
    this._dirty.structure = true;
    this._dirty.telemetry = true;
    this.scheduleFlush();
  }

  setSearch(search) {
    this.search = search || '';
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
      stream.pausedBuffer = [];
      stream.lastArrivalMs = Date.now();
    }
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

  selectStream(repoId) {
    this.selectedRepoId = repoId;
    this.inspectorCategoryFilter = 'all';
    this._dirty.inspector = true;
    this._dirty.inspectorRebuild = true;
    this.scheduleFlush();
  }

  closeInspector() {
    this.selectedRepoId = null;
    this._dirty.inspector = true;
    this._dirty.inspectorRebuild = true;
    this.scheduleFlush();
  }

  setInspectorCategoryFilter(category) {
    this.inspectorCategoryFilter = category || 'all';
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
          (b.displayMetrics.eventsPerMinute || 0) - (a.displayMetrics.eventsPerMinute || 0) ||
          a.name.localeCompare(b.name)
      );
    } else if (this.sortBy === 'recent') {
      list.sort((a, b) => {
        const ta = a.displayMetrics.lastActivityAt || '';
        const tb = b.displayMetrics.lastActivityAt || '';
        if (ta !== tb) return tb.localeCompare(ta);
        return a.name.localeCompare(b.name);
      });
    } else if (this.sortBy === 'events') {
      list.sort(
        (a, b) =>
          (b.displayMetrics.totalEvents || 0) - (a.displayMetrics.totalEvents || 0) ||
          a.name.localeCompare(b.name)
      );
    } else {
      list.sort((a, b) => a.name.localeCompare(b.name) || a.repoId.localeCompare(b.repoId));
    }
    return list;
  }

  computeView(nowMs = Date.now()) {
    const needle = this.search.trim().toLowerCase();
    const visibleStreams = [];

    for (const stream of this.streamsById.values()) {
      if (this.tenantFilter && stream.tenantId !== this.tenantFilter) continue;
      if (this.groupFilter && stream.groupId !== this.groupFilter) continue;

      const status = computeActivityStatus(stream.displayMetrics.lastActivityAt, nowMs);
      if (this.statusFilter === 'hot' && status !== 'hot') continue;
      if (this.statusFilter === 'active' && status !== 'hot' && status !== 'active') continue;
      if (this.statusFilter === 'idle' && status !== 'idle' && status !== 'dormant') continue;

      if (needle) {
        const harnesses = Object.keys(stream.displayMetrics.harnesses || {}).join(' ');
        const latestSummary = stream.displayEvents[stream.displayEvents.length - 1]?.summary || '';
        const hay =
          `${stream.name} ${stream.slug} ${stream.tenantName} ${stream.groupName} ${stream.ownerDisplayName} ${stream.ownerId} ${(stream.tags || []).join(' ')} ${harnesses} ${latestSummary}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }

      visibleStreams.push(stream);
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
        const tenantStreams = sortedVisible.filter((s) => s.tenantId === tenantId);
        const groupIds = new Set(tenantStreams.map((s) => s.groupId));
        if (noNarrowStreamFilter) {
          for (const g of this.groupsById.values()) {
            if (g.tenantId === tenantId && g.status === 'active') {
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
            const gStreams = tenantStreams.filter((s) => s.groupId === gid);
            return {
              groupId: gid,
              name: g?.name || gStreams[0]?.groupName || gid,
              slug: g?.slug || gStreams[0]?.groupSlug || gid,
              members: g?.members || {},
              rollup: computeRollup(gStreams, nowMs),
              streams: gStreams
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));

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
          if (g.status !== 'active') continue;
          if (this.tenantFilter && g.tenantId !== this.tenantFilter) continue;
          if (this.groupFilter && g.groupId !== this.groupFilter) continue;
          groupIds.add(g.groupId);
          seenGroups.add(g.groupId);
          seenTenants.add(g.tenantId);
        }
      }

      for (const gid of groupIds) {
        const g = this.groupsById.get(gid);
        const tenant = g ? this.tenantsById.get(g.tenantId) : null;
        const gStreams = sortedVisible.filter((s) => s.groupId === gid);
        buckets.push({
          key: `group:${gid}`,
          groupBy: 'group',
          label: g?.name || gStreams[0]?.groupName || gid,
          subtitle: `${tenant?.name || gStreams[0]?.tenantName || g?.tenantId || ''} / ${g?.slug || gid}`,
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

    buckets.sort((a, b) => a.label.localeCompare(b.label));

    const overallRollup = computeRollup(sortedVisible, nowMs);

    return {
      bridgeSeq: this.bridgeSeq,
      bridgeHash: this.bridgeHash,
      groupBy: this.groupBy,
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
   * Returns 12 rolling 15-second buckets of upwards size (bytes) and downwards latency (ms)
   * computed directly from SSE-hydrated stream events (with growthSeries bytes fallback).
   */
  getAlignedTelemetryBars(stream, nowMs = Date.now()) {
    const bucketMs = 15_000;
    const count = 12;
    const endBucket = Math.floor(nowMs / bucketMs) * bucketMs;
    const startBucket = endBucket - (count - 1) * bucketMs;
    const buckets = Array.from({ length: count }, (_, idx) => ({
      bucketStartMs: startBucket + idx * bucketMs,
      sizeBytes: 0,
      latencySum: 0,
      latencyCount: 0,
      latencyMs: 0
    }));

    const events = stream?.displayEvents || [];
    for (const ev of events) {
      const ts = Date.parse(ev.ingestedAt || ev.sourceTimestamp || '');
      if (!Number.isFinite(ts) || ts < startBucket || ts > endBucket + bucketMs) continue;
      const idx = Math.min(count - 1, Math.max(0, Math.floor((ts - startBucket) / bucketMs)));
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

  getStreamAvgLatencyMs(stream) {
    const recent = (stream?.displayEvents || []).slice(-12);
    let sum = 0;
    let cnt = 0;
    for (const ev of recent) {
      const lat = computeEventLatencyMs(ev);
      if (lat > 0) {
        sum += lat;
        cnt++;
      }
    }
    return cnt > 0 ? Math.round(sum / cnt) : 0;
  }
}
