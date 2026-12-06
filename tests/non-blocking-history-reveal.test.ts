import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

interface TestStreamStore {
  hydrated: boolean;
  historyTimeSliceBudgetMs: number;
  historyStatus: {
    loading: boolean;
    phase: string;
    deliveredCount: number;
    ingestedCount: number;
    progress: number;
    hydratedSinceMs: number | null;
  };
  revealState: {
    active: boolean;
    startedAtMs: number;
    durationMs: number;
    generation: number;
  };
  streamsById: Map<string, { displayEvents: unknown[]; dataRevision?: number }>;
  applySnapshot: (payload: unknown, kind?: string) => void;
  setTimeRange: (spec: unknown, nowMs?: number) => { needsFetch: boolean };
  applyHistoryBatch: (payload: unknown) => void;
  applyHistoryComplete: (payload: unknown) => void;
  applyStreamGrowth: (payload: unknown) => boolean;
  setSearch: (q: string) => void;
  drainHistoryStep: (budgetMs?: number) => boolean;
  getCachedView: (nowMs?: number) => {
    totals: { totalEvents: number };
    visibleStreams: Array<{ repoId: string; windowEvents: unknown[] }>;
  };
  getRevealProgress: (nowPerf?: number) => number;
  stopClock: () => void;
}

interface StoreModule {
  BridgeStreamStore: new (onFlush: (dirty: Record<string, unknown>, s: TestStreamStore) => void) => TestStreamStore;
  annotateEventMeta: (ev: Record<string, unknown>) => Record<string, unknown>;
  getEventTimestampMs: (ev: Record<string, unknown>) => number;
  computeEventLatencyMs: (ev: Record<string, unknown>) => number;
}

async function loadStoreModule(): Promise<StoreModule> {
  const url = pathToFileURL(path.join(repoRoot, 'ui', 'js', 'stream-store.js')).href;
  return (await import(url)) as unknown as StoreModule;
}

function makeSnapshot(streamCount = 5) {
  const streams = Array.from({ length: streamCount }, (_, i) => ({
    repoId: `repo-${i + 1}`,
    tenantId: 'tenant-1',
    tenantName: 'Shadow Software',
    groupId: 'group-1',
    groupName: 'Core',
    groupSlug: 'core',
    ownerId: 'user:admin',
    ownerDisplayName: 'Admin',
    name: `stream-${i + 1}`,
    slug: `stream-${i + 1}`,
    status: 'active',
    metrics: {
      totalEvents: 0,
      totalBytes: 0,
      eventsPerMinute: 0,
      bytesPerMinute: 0,
      chainIntegrity: 'verified',
      lastActivityAt: new Date().toISOString()
    },
    recentEvents: [],
    agents: [],
    taskStreams: []
  }));

  return {
    bridgeSeq: 1,
    bridgeHash: 'abc123',
    actor: { principalId: 'user:admin', displayName: 'Admin', isSystemAdmin: true },
    tenants: [{ tenantId: 'tenant-1', name: 'Shadow Software', slug: 'shadow', status: 'active', ownerId: 'user:admin', members: {} }],
    groups: [{ groupId: 'group-1', tenantId: 'tenant-1', name: 'Core', slug: 'core', status: 'active', members: {} }],
    aggregated: { buckets: [{ streams }] }
  };
}

function makeSyntheticHistoryEvents(count: number, streamCount = 5, baseMs = Date.now() - 86_400_000) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const ts = baseMs + i * 8_000;
    out.push({
      sourceEventId: `ev-${i + 1}`,
      bridgeSeq: i + 10,
      sourceSeq: i + 1,
      repoId: `repo-${(i % streamCount) + 1}`,
      category: i % 5 === 0 ? 'memory' : 'git',
      type: i % 5 === 0 ? 'lesson.captured' : 'git.commit',
      summary: `Synthetic event #${i + 1}`,
      ingestedAt: new Date(ts + 45).toISOString(),
      sourceTimestamp: new Date(ts).toISOString(),
      totalBytes: 256 + (i % 512),
      harness: 'antigravity',
      chainStatus: 'verified'
    });
  }
  return out;
}

describe('Non-blocking large dataset history loading & progressive reveal', () => {
  const g = globalThis as unknown as {
    requestAnimationFrame?: (cb: (t: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  const origRaf = g.requestAnimationFrame;
  const origCancelRaf = g.cancelAnimationFrame;

  afterEach(() => {
    if (origRaf) {
      g.requestAnimationFrame = origRaf;
    } else {
      delete g.requestAnimationFrame;
    }
    if (origCancelRaf) {
      g.cancelAnimationFrame = origCancelRaf;
    } else {
      delete g.cancelAnimationFrame;
    }
  });

  it('pre-parses numeric event metadata once and avoids repeated Date.parse work', async () => {
    const mod = await loadStoreModule();
    const ev: Record<string, unknown> = {
      ingestedAt: '2026-12-06T12:00:00.120Z',
      sourceTimestamp: '2026-12-06T12:00:00.000Z',
      totalBytes: 512
    };
    mod.annotateEventMeta(ev);
    expect(ev._tsMs).toBe(Date.parse('2026-12-06T12:00:00.120Z'));
    expect(ev._latMs).toBe(120);
    expect(ev._sizeBytes).toBe(512);
    expect(mod.getEventTimestampMs(ev)).toBe(ev._tsMs);
    expect(mod.computeEventLatencyMs(ev)).toBe(120);
  });

  it('time-slices 10,000 All-Time events without mid-stream DOM structure thrashing and triggers smooth reveal', async () => {
    const mod = await loadStoreModule();
    const rafQueue: Array<() => void> = [];
    let rafSeq = 1;
    g.requestAnimationFrame = (cb: (t: number) => void) => {
      rafQueue.push(() => cb(performance.now()));
      return rafSeq++;
    };
    g.cancelAnimationFrame = () => {};

    const structureFlushes: number[] = [];
    let totalFlushes = 0;
    const store = new mod.BridgeStreamStore((dirty) => {
      totalFlushes += 1;
      if (dirty.structure) structureFlushes.push(totalFlushes);
    });

    const nowMs = Date.now();
    store.applySnapshot(makeSnapshot(5), 'snapshot');
    // Drain initial snapshot flush
    while (rafQueue.length > 0) rafQueue.shift()!();
    const structureBeforeSwitch = structureFlushes.length;

    // Switch from Now (1m) -> All Time
    const res = store.setTimeRange({ kind: 'preset', presetId: 'all' }, nowMs);
    expect(res.needsFetch).toBe(true);
    expect(store.historyStatus.loading).toBe(true);
    expect(store.historyStatus.phase).toBe('fetching');

    // Stream 40 batches x 250 events = 10,000 events
    const allEvents = makeSyntheticHistoryEvents(10_000, 5, nowMs - 86_400_000);
    for (let i = 0; i < allEvents.length; i += 250) {
      store.applyHistoryBatch({
        chunkIndex: i / 250 + 1,
        sinceMs: 0,
        untilMs: null,
        events: allEvents.slice(i, i + 250)
      });
    }

    // Mid-stream: zero structural DOM rebuilds while batches are queued
    expect(structureFlushes.length).toBe(structureBeforeSwitch);
    expect(store.historyStatus.phase).toBe('hydrating');
    expect(store.historyStatus.deliveredCount).toBe(10_000);

    // Send history.complete while queue is still draining
    store.applyHistoryComplete({
      sinceMs: 0,
      untilMs: null,
      deliveredCount: 10_000,
      totalMatched: 10_000,
      truncated: false,
      auditEvents: []
    });

    // Drain in bounded time-slices (strict <= 3.5ms budget per step)
    let steps = 0;
    while (store.historyStatus.loading && steps < 200) {
      store.drainHistoryStep(3.5);
      steps += 1;
    }
    // Flush final scheduled UI update
    while (rafQueue.length > 0) rafQueue.shift()!();

    expect(store.historyStatus.loading).toBe(false);
    expect(store.historyStatus.ingestedCount).toBe(10_000);
    expect(store.historyStatus.phase).toBe('revealing');
    expect(store.revealState.active).toBe(true);
    expect(store.revealState.generation).toBeGreaterThanOrEqual(1);

    // Only ONE structural DOM reconciliation happened for the entire 10,000-event hydration!
    expect(structureFlushes.length).toBe(structureBeforeSwitch + 1);

    // Verify smooth easeOutCubic reveal curve progression from 0 -> 1
    const start = store.revealState.startedAtMs;
    const dur = store.revealState.durationMs;
    const p0 = store.getRevealProgress(start);
    const pHalf = store.getRevealProgress(start + dur * 0.5);
    const pEnd = store.getRevealProgress(start + dur + 10);
    expect(p0).toBe(0);
    expect(pHalf).toBeGreaterThan(0.8); // easeOutCubic(0.5) = 0.875
    expect(pEnd).toBe(1);
    expect(store.revealState.active).toBe(false);
    expect(store.historyStatus.phase).toBe('idle');

    // Verify memoized 60fps getCachedView returns exact cached instance with sub-millisecond cost
    const v1 = store.getCachedView(nowMs);
    expect(v1.totals.totalEvents).toBe(10_000);
    const t0 = performance.now();
    for (let f = 0; f < 60; f++) {
      const vf = store.getCachedView(nowMs);
      expect(vf).toBe(v1);
    }
    const elapsed60FramesMs = performance.now() - t0;
    expect(elapsed60FramesMs).toBeLessThan(15);

    // Verify cache invalidates on filter change
    store.setSearch('stream-1');
    const vFiltered = store.getCachedView(nowMs);
    expect(vFiltered).not.toBe(v1);
    expect(vFiltered.visibleStreams.length).toBe(1);

    store.stopClock();
  });

  it('renders zero-CLS progress chrome and reduced-motion styles in UI assets', async () => {
    const html = await fsp.readFile(path.join(repoRoot, 'ui', 'index.html'), 'utf8');
    const css = await fsp.readFile(path.join(repoRoot, 'ui', 'styles.css'), 'utf8');
    expect(html).toContain('id="karen-progress-bar"');
    expect(html).toContain('id="karen-progress-fill"');
    expect(html).toContain('id="karen-hydrate-pill"');
    expect(html).toContain('id="karen-hydrate-text"');
    expect(css).toContain('.karen-progress-bar');
    expect(css).toContain('.karen-hydrate-pill');
    expect(css).toContain('.stream-row.is-revealing');
    expect(css).toContain('prefers-reduced-motion: reduce');
  });
});
