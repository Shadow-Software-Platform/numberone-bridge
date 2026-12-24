import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

interface DroughtResult {
  stress: number;
  waterPct: number;
  landPct: number;
  level: string;
  drivers: string[];
}

interface SeismicResult {
  eventType: string;
  magnitude: number;
  severity: string;
  reason: string;
  summary: string;
}

interface TsunamiResult {
  eventType: string;
  intensity: number;
  reason: string;
  summary: string;
}

interface GeophysicalModule {
  computeLiveDroughtStress: (input?: Record<string, unknown>) => DroughtResult;
  classifySeismicEvent: (ev: Record<string, unknown>) => SeismicResult | null;
  classifyTsunamiSurge: (
    ev: Record<string, unknown>,
    recentArrivalTimesMs?: number[],
    nowMs?: number
  ) => TsunamiResult | null;
}

const geoModUrl = pathToFileURL(path.resolve(process.cwd(), 'ui/js/geophysical-telemetry.js')).href;

describe('Pure Event-Driven Geophysical Telemetry (Drought, Earthquake, Tsunami)', () => {
  it('maintains exact 70% water / 30% land when green and lowers water strictly under real resource/stream strain', async () => {
    const { computeLiveDroughtStress } = (await import(geoModUrl)) as GeophysicalModule;

    const green = computeLiveDroughtStress({
      transportMetrics: {
        serverEventLoopLagMs: 4.5,
        serverWriteQueueDepth: 0,
        serverDroppedFrames: 0
      },
      totals: { p95LatencyMs: 320, avgLatencyMs: 140 },
      visibleStreams: [
        { chainIntegrity: 'verified', raw: { displayMetrics: { healthScore: 98, crashesCount: 0 } } },
        { chainIntegrity: 'verified', raw: { displayMetrics: { healthScore: 95, crashesCount: 0 } } }
      ]
    });
    expect(green.stress).toBe(0);
    expect(green.waterPct).toBe(70);
    expect(green.landPct).toBe(30);
    expect(green.level).toBe('GREEN');
    expect(green.drivers).toEqual(['nominal']);

    const strained = computeLiveDroughtStress({
      transportMetrics: {
        serverEventLoopLagMs: 95,
        serverWriteQueueDepth: 22,
        serverDroppedFrames: 6
      },
      totals: { p95LatencyMs: 1850 },
      visibleStreams: [
        { chainIntegrity: 'gap_detected', raw: { displayMetrics: { healthScore: 52, crashesCount: 2 } } },
        { chainIntegrity: 'verified', raw: { displayMetrics: { healthScore: 96, crashesCount: 0 } } }
      ]
    });
    expect(strained.stress).toBeGreaterThan(0.75);
    expect(strained.waterPct).toBeLessThan(30);
    expect(strained.waterPct).toBeGreaterThanOrEqual(15);
    expect(strained.level).toBe('DROUGHT');
    expect(strained.drivers.join(' ')).toContain('lag 95ms');
    expect(strained.drivers.join(' ')).toContain('queue 22');
    expect(strained.drivers.join(' ')).toContain('1 degraded');
  });

  it('triggers Earthquakes strictly on live fault/crash/issue/blocked-arbitration events and ignores nominal events', async () => {
    const { classifySeismicEvent } = (await import(geoModUrl)) as GeophysicalModule;

    expect(classifySeismicEvent({ type: 'fs.modified', summary: 'Updated file' })).toBeNull();
    expect(classifySeismicEvent({ type: 'git.commit', summary: 'Committed cleanly' })).toBeNull();
    expect(
      classifySeismicEvent({
        type: 'arbitration.decided',
        summary: 'Approved deployment',
        telemetry: { verdict: 'approve' }
      })
    ).toBeNull();

    const crash = classifySeismicEvent({ type: 'exec.crashed', summary: 'SIGSEGV in worker' });
    expect(crash?.eventType).toBe('exec.crashed');
    expect(crash?.magnitude).toBe(1.0);

    const fail = classifySeismicEvent({ type: 'exec.failed', summary: 'vitest exit 1' });
    expect(fail?.eventType).toBe('exec.failed');
    expect(fail?.magnitude).toBeGreaterThan(0.7);

    const issue = classifySeismicEvent({ type: 'issue.opened', summary: 'Critical auth regression' });
    expect(issue?.eventType).toBe('issue.opened');

    const veto = classifySeismicEvent({
      type: 'arbitration.decided',
      summary: 'Vetoed force push to master'
    });
    expect(veto?.reason).toBe('arbitration.blocked');
  });

  it('triggers Tsunamis strictly on live ingestion bursts, large payloads, major diffs, or bulk sync/release waves', async () => {
    const { classifyTsunamiSurge } = (await import(geoModUrl)) as GeophysicalModule;
    const now = 1_750_000_000_000;

    expect(classifyTsunamiSurge({ type: 'fs.modified', totalBytes: 1200 }, [now - 1000, now], now)).toBeNull();

    // 5-event burst within 4s
    const burst = classifyTsunamiSurge(
      { type: 'fs.modified', totalBytes: 800 },
      [now - 2500, now - 1900, now - 1200, now - 500, now],
      now
    );
    expect(burst?.reason).toContain('burst (5 ev/4s)');

    // Large payload wave (>= 32 KiB)
    const bigPayload = classifyTsunamiSurge({ type: 'chat.turn', totalBytes: 65_536 }, [now], now);
    expect(bigPayload?.reason).toContain('payload wave (64 KB)');

    // Large code churn wave (>= 250 lines)
    const bigDiff = classifyTsunamiSurge(
      { type: 'git.commit', totalBytes: 2048, telemetry: { linesAdded: 310, linesRemoved: 45 } },
      [now],
      now
    );
    expect(bigDiff?.reason).toContain('diff surge (+310/-45)');

    // Bulk sync / release / merge wave
    const release = classifyTsunamiSurge({ type: 'release.published', totalBytes: 900 }, [now], now);
    expect(release?.reason).toBe('release.published');
  });

  it('includes live SSE stream.growth events immediately under +5s server-ahead clock skew and keeps focused POI unlocked', async () => {
    const storeUrl = pathToFileURL(path.resolve(process.cwd(), 'ui/js/stream-store.js')).href;
    const { BridgeStreamStore } = (await import(storeUrl)) as {
      BridgeStreamStore: new (onFlush: () => void) => {
        applySnapshot: (snap: Record<string, unknown>, kind: string) => void;
        applyStreamGrowth: (payload: Record<string, unknown>) => boolean;
        setFocusedRepo: (repoId: string | null) => void;
        lockedPoint: unknown;
        getCachedView: (nowMs: number) => {
          totals: { totalEvents: number };
          visibleStreams: Array<{ repoId: string; windowEvents: Array<{ summary: string }> }>;
        };
        getAlignedTelemetryBars: (stream: unknown, nowMs: number) => Array<{ sizeBytes: number }>;
      };
    };

    const nowMs = Date.now();
    const store = new BridgeStreamStore(() => {});
    store.applySnapshot(
      {
        bridgeSeq: 10,
        tenants: [{ tenantId: 'ten_1', slug: 't1', name: 'Tenant 1', status: 'active', ownerId: 'u1', members: {} }],
        groups: [{ groupId: 'grp_1', tenantId: 'ten_1', slug: 'g1', name: 'Group 1', status: 'active', members: {} }],
        aggregated: {
          buckets: [
            {
              streams: [
                {
                  repoId: 'rep_1',
                  tenantId: 'ten_1',
                  tenantName: 'Tenant 1',
                  groupId: 'grp_1',
                  groupName: 'Group 1',
                  ownerId: 'u1',
                  ownerDisplayName: 'User',
                  slug: 'stream-1',
                  name: 'stream-1',
                  status: 'active',
                  metrics: { totalEvents: 1, totalBytes: 100, lastActivityAt: new Date(nowMs - 10_000).toISOString() },
                  recentEvents: [
                    {
                      bridgeSeq: 10,
                      sourceSeq: 1,
                      sourceEventId: 'ev_old',
                      type: 'fs.modified',
                      category: 'filesystem',
                      summary: 'Old event before focus',
                      totalBytes: 100,
                      ingestedAt: new Date(nowMs - 10_000).toISOString()
                    }
                  ],
                  agents: [],
                  taskStreams: []
                }
              ]
            }
          ]
        }
      },
      'snapshot'
    );

    // Focus stream -> must NOT freeze lockedPoint on stale event
    store.setFocusedRepo('rep_1');
    expect(store.lockedPoint).toBeNull();

    // Remote server clock is +5,000 ms ahead of local browser Date.now()
    const skewedFutureIso = new Date(nowMs + 5_000).toISOString();
    const applied = store.applyStreamGrowth({
      bridgeSeq: 11,
      bridgeEventId: 'be_11',
      timestamp: skewedFutureIso,
      repoId: 'rep_1',
      repoName: 'stream-1',
      tenantId: 'ten_1',
      tenantName: 'Tenant 1',
      groupId: 'grp_1',
      groupName: 'Group 1',
      streamEvent: {
        bridgeSeq: 11,
        sourceSeq: 2,
        sourceEventId: 'ev_live_skew',
        type: 'chat.turn',
        category: 'chat',
        summary: 'Fresh live event from clock-ahead server',
        totalBytes: 512,
        ingestedAt: skewedFutureIso
      },
      metrics: { totalEvents: 2, totalBytes: 612, lastActivityAt: skewedFutureIso }
    });
    expect(applied).toBe(true);

    const view = store.getCachedView(nowMs);
    expect(view.totals.totalEvents).toBe(2);
    const s = view.visibleStreams[0]!;
    expect(s.windowEvents.map((e) => e.summary)).toContain('Fresh live event from clock-ahead server');
    const bars = store.getAlignedTelemetryBars(s, nowMs);
    expect(bars[bars.length - 1]!.sizeBytes).toBeGreaterThanOrEqual(512);
  });
});
