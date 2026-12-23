import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';
import { BridgeStreamSimulator } from '../src/simulator/stream-simulator.js';

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

interface ParsedFrame {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

class MiniSseReader {
  private readonly controller = new AbortController();
  private readonly events: ParsedFrame[] = [];
  private readonly waiters: Array<() => void> = [];
  private readerPromise: Promise<void> | null = null;

  public async connect(url: string): Promise<void> {
    const res = await fetch(url, {
      headers: { Accept: 'text/event-stream' },
      signal: this.controller.signal
    });
    if (!res.ok || !res.body) {
      throw new Error(`SSE failed: ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    this.readerPromise = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const lines = raw.split('\n');
            let id: string | undefined;
            let event = 'message';
            const dataLines: string[] = [];
            for (const line of lines) {
              if (line.startsWith('id:')) id = line.slice(3).trim();
              else if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              this.events.push({
                id,
                event,
                data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>
              });
              while (this.waiters.length > 0) this.waiters.shift()!();
            }
          }
        }
      } catch {
        // Closed
      }
    })();
  }

  public async waitFor(predicate: (f: ParsedFrame) => boolean, timeoutMs = 5000): Promise<ParsedFrame> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const hit = this.events.find(predicate);
      if (hit) return hit;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for SSE frame; got: ${this.events.map((e) => e.event).join(', ')}`
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 200));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  public getAll(): ParsedFrame[] {
    return [...this.events];
  }

  public async close(): Promise<void> {
    this.controller.abort();
    await this.readerPromise?.catch(() => undefined);
  }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('100% SSE-Driven UI Pipeline & Client Stream Store', () => {
  it('hydrates principals, audit trail, runtime status, integrity broadcasts, and feeds BridgeStreamStore without any REST reads', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-uisse-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const simulator = new BridgeStreamSimulator(engine);
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'admin-tok', allowDevHeaderAuth: true },
      simulator
    });
    activeServers.push(server);

    const { url } = await server.listen();
    await simulator.seedDemoTopologyIfEmpty();

    // Serve modular static UI assets cleanly
    const jsRes = await fetch(`${url}/js/stream-store.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('application/javascript');
    const transportRes = await fetch(`${url}/js/sse-transport.js`);
    expect(transportRes.status).toBe(200);
    const canvasRes = await fetch(`${url}/js/karen-canvas.js`);
    expect(canvasRes.status).toBe(200);

    // Connect System Admin SSE and feed real SSE frames into the real browser BridgeStreamStore
    const adminSse = new MiniSseReader();
    await adminSse.connect(`${url}/api/v1/sse?groupBy=tenant&principal=system:admin`);

    const snap = await adminSse.waitFor((f) => f.event === 'snapshot');
    expect(Array.isArray(snap.data.principals)).toBe(true);
    expect((snap.data.principals as unknown[]).length).toBeGreaterThanOrEqual(5);
    expect(Array.isArray(snap.data.recentAuditEvents)).toBe(true);
    expect((snap.data.recentAuditEvents as unknown[]).length).toBeGreaterThan(0);
    expect((snap.data.server as { simulatorAvailable: boolean }).simulatorAvailable).toBe(true);

    // Import real client store & formatter modules directly
    const storeMod = (await import(new URL('../ui/js/stream-store.js', import.meta.url).href)) as {
      computeEventLatencyMs: (ev: { ingestedAt?: string; sourceTimestamp?: string; latencyMs?: number }) => number;
      BridgeStreamStore: new (onFlush: (dirty: unknown, s: unknown) => void) => {
        highlightEffectsEnabled: boolean;
        dashboardCollapsed: boolean;
        arrivalRipples: unknown[];
        toggleHighlightEffects: () => void;
        toggleDashboardCollapsed: () => void;
        applySnapshot: (payload: unknown, kind?: string) => void;
        applyStreamGrowth: (payload: unknown) => boolean;
        applyRuntimeStatus: (payload: unknown) => void;
        applyIntegrityReport: (report: unknown) => void;
        setGroupBy: (g: string) => void;
        toggleStreamPause: (repoId: string) => void;
        toggleStreamPin: (repoId: string) => void;
        setSearch: (q: string) => void;
        stopClock: () => void;
        getAlignedTelemetryBars: (
          stream: unknown,
          nowMs?: number
        ) => Array<{ sizeBytes: number; latencyMs: number }>;
        streamsById: Map<
          string,
          {
            repoId: string;
            name: string;
            paused: boolean;
            pausedBuffer: unknown[];
            displayMetrics: { totalEvents: number };
            liveMetrics: { totalEvents: number };
          }
        >;
        auditEvents: Array<{ globalSeq: number; hash: string }>;
        server: { simulatorRunning: boolean };
        computeView: () => {
          totals: { streamCount: number; totalEvents: number; avgLatencyMs: number };
          buckets: Array<{ key: string; label: string; streams: unknown[] }>;
        };
      };
    };
    const fmtMod = (await import(new URL('../ui/js/formatters.js', import.meta.url).href)) as {
      buildBiDirectionalBarSvg: (
        series: Array<{ sizeBytes: number; latencyMs: number }>,
        height?: number
      ) => string;
    };

    let flushCount = 0;
    const store = new storeMod.BridgeStreamStore(() => {
      flushCount++;
    });

    // Verify new event highlight effect is OFF by default and collapsible dashboard toggles cleanly
    expect(store.highlightEffectsEnabled).toBe(false);
    expect(store.dashboardCollapsed).toBe(false);
    store.toggleDashboardCollapsed();
    expect(store.dashboardCollapsed).toBe(true);
    store.toggleDashboardCollapsed();
    expect(store.dashboardCollapsed).toBe(false);

    // Verify latency delta calculation + upwards green (size) & downwards red (latency) bar SVG
    expect(
      storeMod.computeEventLatencyMs({
        sourceTimestamp: '2026-11-28T10:00:00.000Z',
        ingestedAt: '2026-11-28T10:00:00.145Z'
      })
    ).toBe(145);

    // 1. Hydrate purely from SSE snapshot
    store.applySnapshot(snap.data, 'snapshot');
    expect(store.streamsById.size).toBe(6);
    expect(store.auditEvents.length).toBeGreaterThan(0);

    // Instant client-side pivoting across all 3 perspectives (Tenant / Group / Owner)
    const byTenant = store.computeView();
    expect(byTenant.totals.streamCount).toBe(6);
    expect(byTenant.totals.avgLatencyMs).toBeGreaterThan(0);
    expect(byTenant.buckets.length).toBe(2);

    const firstStream = Array.from(store.streamsById.values())[0]!;
    const biBars = store.getAlignedTelemetryBars(firstStream);
    expect(biBars.length).toBe(12);
    const biSvg = fmtMod.buildBiDirectionalBarSvg(biBars, 24);
    expect(biSvg).toContain('var(--accent-emerald)');
    expect(biSvg).toContain('var(--accent-coral)');

    store.setGroupBy('group');
    expect(store.computeView().buckets.length).toBe(3);

    store.setGroupBy('owner');
    expect(store.computeView().buckets.length).toBe(4);
    store.setGroupBy('tenant');

    // 2. Test per-stream non-blocking Pause while sibling streams keep updating live over SSE
    const streams = Array.from(store.streamsById.values());
    const pausedStream = streams[0]!;
    const liveStream = streams[1]!;
    const initialPausedCount = pausedStream.displayMetrics.totalEvents;
    const initialLiveCount = liveStream.displayMetrics.totalEvents;

    store.toggleStreamPause(pausedStream.repoId);
    expect(pausedStream.paused).toBe(true);

    // Ingest into BOTH streams via write commands
    await fetch(`${url}/api/v1/repos/${encodeURIComponent(pausedStream.repoId)}/streams/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'system:admin' },
      body: JSON.stringify({ type: 'fs.modified', summary: 'Buffered while paused' })
    });
    await fetch(`${url}/api/v1/repos/${encodeURIComponent(liveStream.repoId)}/streams/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'system:admin' },
      body: JSON.stringify({ type: 'git.commit', summary: 'Streaming live unpaused' })
    });

    const gPaused = await adminSse.waitFor(
      (f) => f.event === 'stream.growth' && f.data.repoId === pausedStream.repoId
    );
    const gLive = await adminSse.waitFor(
      (f) => f.event === 'stream.growth' && f.data.repoId === liveStream.repoId
    );

    expect(typeof gLive.data.bridgeHash).toBe('string');
    expect(gLive.data.repoName).toBe(liveStream.name);

    store.applyStreamGrowth(gPaused.data);
    store.applyStreamGrowth(gLive.data);

    // Highlight FX is OFF by default -> zero arrival ripples created
    expect(store.arrivalRipples.length).toBe(0);
    // Toggle FX ON -> subsequent arrival creates a ripple
    store.toggleHighlightEffects();
    expect(store.highlightEffectsEnabled).toBe(true);
    store.applyStreamGrowth(gLive.data);
    expect(store.arrivalRipples.length).toBe(1);
    store.toggleHighlightEffects();
    expect(store.arrivalRipples.length).toBe(0);

    // Paused stream freezes its displayMetrics and buffers the frame; sibling updates immediately!
    expect(pausedStream.displayMetrics.totalEvents).toBe(initialPausedCount);
    expect(pausedStream.pausedBuffer.length).toBe(1);
    expect(liveStream.displayMetrics.totalEvents).toBe(initialLiveCount + 1);

    // Live audit journal updated purely from SSE stream.growth with SHA-256 hash
    expect(store.auditEvents[0]?.hash).toBe(gLive.data.bridgeHash);

    // Resuming flushes buffered state atomically
    store.toggleStreamPause(pausedStream.repoId);
    expect(pausedStream.paused).toBe(false);
    expect(pausedStream.pausedBuffer.length).toBe(0);
    expect(pausedStream.displayMetrics.totalEvents).toBe(initialPausedCount + 1);

    // 3. Test runtime.status broadcast over SSE on simulator start/stop
    await fetch(`${url}/api/v1/simulator/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'system:admin' },
      body: JSON.stringify({ intervalMs: 5000 })
    });
    const rtStart = await adminSse.waitFor(
      (f) => f.event === 'runtime.status' && f.data.simulatorRunning === true
    );
    store.applyRuntimeStatus(rtStart.data);
    expect(store.server.simulatorRunning).toBe(true);

    await fetch(`${url}/api/v1/simulator/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'system:admin' },
      body: '{}'
    });
    const rtStop = await adminSse.waitFor(
      (f) => f.event === 'runtime.status' && f.data.simulatorRunning === false
    );
    store.applyRuntimeStatus(rtStop.data);
    expect(store.server.simulatorRunning).toBe(false);

    // 4. Test integrity.verified broadcast over SSE
    await fetch(`${url}/api/v1/integrity/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'system:admin' },
      body: '{}'
    });
    const verifyFrame = await adminSse.waitFor((f) => f.event === 'integrity.verified');
    expect(verifyFrame.data.valid).toBe(true);
    store.applyIntegrityReport(verifyFrame.data);

    // Wait one tick to confirm coalesced flush runs
    await new Promise((r) => setTimeout(r, 30));
    expect(flushCount).toBeGreaterThan(0);

    store.stopClock();
    await adminSse.close();
  });

  it('strictly isolates snapshot.principals and snapshot.recentAuditEvents in production token-only mode', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-uiiso-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'prod-admin-secret', allowDevHeaderAuth: false }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer prod-admin-secret'
    };

    const tokAlice = (await fetch(`${url}/api/v1/tokens`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ principalId: 'user:alice', label: 'a' })
    }).then((r) => r.json())) as { rawToken: string };

    const tokBob = (await fetch(`${url}/api/v1/tokens`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ principalId: 'user:bob', label: 'b' })
    }).then((r) => r.json())) as { rawToken: string };

    // Alice creates private tenant + group + repo + stream event
    const tA = (await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAlice.rawToken}` },
      body: JSON.stringify({ slug: 'secret-org', name: 'Secret Org' })
    }).then((r) => r.json())) as { tenant: { tenantId: string } };

    const gA = (await fetch(`${url}/api/v1/tenants/${tA.tenant.tenantId}/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAlice.rawToken}` },
      body: JSON.stringify({ slug: 'secret-grp', name: 'Secret Grp' })
    }).then((r) => r.json())) as { group: { groupId: string } };

    const rA = (await fetch(`${url}/api/v1/groups/${gA.group.groupId}/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAlice.rawToken}` },
      body: JSON.stringify({ slug: 'secret-repo', name: 'Secret Repo' })
    }).then((r) => r.json())) as { repo: { repoId: string } };

    await fetch(`${url}/api/v1/repos/${rA.repo.repoId}/streams/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAlice.rawToken}` },
      body: JSON.stringify({ type: 'lesson.captured', summary: 'Top secret event' })
    });

    const bobSse = new MiniSseReader();
    await bobSse.connect(`${url}/api/v1/sse?groupBy=tenant&token=${encodeURIComponent(tokBob.rawToken)}`);
    const bobSnap = await bobSse.waitFor((f) => f.event === 'snapshot');

    const bobPrincipals = bobSnap.data.principals as Array<{ principalId: string }>;
    expect(bobPrincipals.every((p) => p.principalId === 'user:bob')).toBe(true);

    const bobAudit = bobSnap.data.recentAuditEvents as Array<{ tenantId?: string; repoId?: string }>;
    expect(bobAudit.some((e) => e.tenantId === tA.tenant.tenantId || e.repoId === rA.repo.repoId)).toBe(false);

    await bobSse.close();
  });

  it('enforces zero REST read-polling endpoints in ui/ (100% SSE-driven read fitness test)', async () => {
    const uiRoot = path.resolve(process.cwd(), 'ui');
    const forbiddenRestReads = /\/api\/v1\/(?:aggregations|events|principals)\b/;
    const violations: string[] = [];

    async function walk(dir: string): Promise<void> {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
          const content = await fsp.readFile(full, 'utf8');
          if (forbiddenRestReads.test(content)) {
            violations.push(path.relative(uiRoot, full));
          }
        }
      }
    }

    await walk(uiRoot);
    expect(violations).toEqual([]);
  });

  it('tags inline category forms with distinct data-cat-form-mode values and preserves newer categoryAction when create resolves after SSE', async () => {
    const { BridgeStreamStore } = (await import(new URL('../ui/js/stream-store.js', import.meta.url).href)) as {
      BridgeStreamStore: new (cb: () => void) => {
        groupsById: Map<string, { groupId: string; name: string; description?: string; status: string }>;
        categoryAction: Record<string, unknown> | null;
        setCategoryAction: (action: Record<string, unknown> | null) => void;
        showCategoryNotice: (msg: string, isErr?: boolean) => void;
        stopClock: () => void;
      };
    };
    const { BridgeRenderer } = (await import(new URL('../ui/js/renderers.js', import.meta.url).href)) as {
      BridgeRenderer: new (actions: Record<string, unknown>) => {
        _buildCreateCategoryForm: (tenantId: string, label: string, store: unknown) => {
          dataset: Record<string, string>;
          listeners: Record<string, Array<(e: unknown) => unknown>>;
          fields: Record<string, { value: string }>;
        };
        _buildEditCategoryForm: (groupId: string, store: unknown) => {
          dataset: Record<string, string>;
        };
      };
    };

    const prevDocument = (globalThis as Record<string, unknown>).document;
    const makeFakeForm = () => {
      const listeners: Record<string, Array<(e: unknown) => unknown>> = {};
      const fields: Record<string, { value: string; disabled?: boolean; focus: () => void; select: () => void; addEventListener: (ev: string, fn: () => void) => void }> = {
        '[name="name"]': { value: 'Gamma QA', focus: () => {}, select: () => {}, addEventListener: () => {} },
        '[name="slug"]': { value: 'gamma-qa', focus: () => {}, select: () => {}, addEventListener: () => {} },
        '[name="description"]': { value: '', focus: () => {}, select: () => {}, addEventListener: () => {} },
        '.cat-confirm-btn': { value: '', disabled: false, focus: () => {}, select: () => {}, addEventListener: () => {} },
        '.cat-cancel-btn': { value: '', focus: () => {}, select: () => {}, addEventListener: () => {} }
      };
      return {
        className: '',
        dataset: {} as Record<string, string>,
        innerHTML: '',
        listeners,
        fields,
        querySelector: (sel: string) => fields[sel] ?? null,
        addEventListener: (ev: string, fn: (e: unknown) => unknown) => {
          (listeners[ev] ??= []).push(fn);
        }
      };
    };
    (globalThis as Record<string, unknown>).document = { createElement: () => makeFakeForm() };

    try {
      let resolveCreate!: (val: { ok: boolean }) => void;
      const createPromise = new Promise<{ ok: boolean }>((r) => {
        resolveCreate = r;
      });
      const store = new BridgeStreamStore(() => {});
      store.groupsById.set('grp-gamma', { groupId: 'grp-gamma', name: 'Gamma QA', description: '', status: 'active' });
      const renderer = new BridgeRenderer({
        onCreateCategory: () => createPromise,
        onUpdateCategory: async () => ({ ok: true })
      });

      store.setCategoryAction({ mode: 'create', tenantId: 'ten-1' });
      const createForm = renderer._buildCreateCategoryForm('ten-1', 'Tenant 1', store);
      const editForm = renderer._buildEditCategoryForm('grp-gamma', store);

      expect(createForm.dataset.catFormMode).toBe('create');
      expect(createForm.dataset.tenantId).toBe('ten-1');
      expect(editForm.dataset.catFormMode).toBe('edit');
      expect(editForm.dataset.groupId).toBe('grp-gamma');

      // Submit create form; before HTTP POST resolves, SSE renders Gamma QA and user clicks Edit
      const submitPromise = createForm.listeners.submit?.[0]?.({ preventDefault: () => {} });
      store.setCategoryAction({ mode: 'edit', groupId: 'grp-gamma' });
      resolveCreate({ ok: true });
      await submitPromise;

      expect(store.categoryAction).toEqual({ mode: 'edit', groupId: 'grp-gamma' });
      store.stopClock();
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
    }
  });
});
