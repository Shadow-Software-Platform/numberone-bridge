import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';
import { BridgeViewerWebProxy } from '../src/viewer/web-proxy.js';

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

interface ParsedFrame {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

class SseReader {
  private readonly controller = new AbortController();
  private readonly events: ParsedFrame[] = [];
  private readonly waiters: Array<() => void> = [];
  private readerPromise: Promise<void> | null = null;

  public async connect(url: string, headers: Record<string, string> = {}): Promise<void> {
    const res = await fetch(url, {
      headers: { Accept: 'text/event-stream', ...headers },
      signal: this.controller.signal
    });
    if (!res.ok || !res.body) {
      throw new Error(`SSE connect failed: HTTP ${res.status}`);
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
        // Aborted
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

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  return (await res.json()) as T;
}

function canonicalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (v && typeof v === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined) sorted[k] = canonicalize(val);
    }
    return sorted;
  }
  return v;
}

function makeHashChainedSourceEvent(
  prevHash: string,
  seq: number,
  fields: {
    id: string;
    timestamp: string;
    type: string;
    summary: string;
    harness?: string;
    sessionId?: string;
    causationId?: string;
    correlationId?: string;
    tags?: string[];
    payload?: Record<string, unknown>;
  }
) {
  const base = {
    schemaVersion: 1,
    id: fields.id,
    seq,
    timestamp: fields.timestamp,
    type: fields.type,
    actor: { kind: 'ai-agent', id: 'orch-1', name: 'Orchestrator' },
    harness: fields.harness ?? 'claude-code',
    sessionId: fields.sessionId ?? 'sess-subtask-01',
    ...(fields.causationId ? { causationId: fields.causationId } : {}),
    ...(fields.correlationId ? { correlationId: fields.correlationId } : {}),
    summary: fields.summary,
    affectedPaths: [],
    tags: fields.tags ?? [],
    payload: fields.payload ?? {},
    prevHash
  };
  const hash = crypto.createHash('sha256').update(JSON.stringify(canonicalize(base))).digest('hex');
  return { ...base, hash };
}

async function startServer() {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-feat-'));
  tempDirs.push(dataDir);
  const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
  const server = new BridgeHttpServer({
    engine,
    host: '127.0.0.1',
    port: 0,
    auth: { adminToken: 'admin-tok', allowDevHeaderAuth: true }
  });
  activeServers.push(server);
  const addr = await server.listen();
  return { server, engine, url: addr.url };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Category Maintenance, Splunk SSE History & Subtasks/Subprocesses End-to-End', () => {
  it('enforces dual RBAC on POST /repos/:repoId/move, guards GROUP_NOT_EMPTY on archive, and emits SSE resync on visibility loss', async () => {
    const { url } = await startServer();
    const adminHdr = { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' };

    const t1 = (
      await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'acme', name: 'Acme Corp', ownerId: 'user:raul' })
      })
    ).tenant;

    const t2 = (
      await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'other', name: 'Other Corp', ownerId: 'user:elena' })
      })
    ).tenant;

    const catA = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${t1.tenantId}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'platform', name: 'Platform', ownerId: 'user:maya' })
      })
    ).group;

    const catB = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${t1.tenantId}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'security', name: 'Security', ownerId: 'user:raul' })
      })
    ).group;

    const catOtherTenant = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${t2.tenantId}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'external', name: 'External', ownerId: 'user:elena' })
      })
    ).group;

    // Grant user:liam reader access ONLY to catA
    await fetch(`${url}/api/v1/groups/${catA.groupId}/members/user:liam`, {
      method: 'PUT',
      headers: adminHdr,
      body: JSON.stringify({ role: 'reader' })
    });

    // Register repo in catA
    const repo = (
      await fetchJson<{ repo: { repoId: string } }>(`${url}/api/v1/groups/${catA.groupId}/repos`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'payments-api', name: 'payments-api', ownerId: 'user:maya' })
      })
    ).repo;

    // 1. Archiving non-empty category MUST fail with 409 GROUP_NOT_EMPTY
    const archBlocked = await fetch(`${url}/api/v1/groups/${catA.groupId}`, {
      method: 'DELETE',
      headers: adminHdr
    });
    expect(archBlocked.status).toBe(409);
    const archBody = (await archBlocked.json()) as { error: { code: string } };
    expect(archBody.error.code).toBe('GROUP_NOT_EMPTY');

    // 2. Maya owns repo & catA, but has NO register rights in catB -> 403 FORBIDDEN
    const mayaDenied = await fetch(`${url}/api/v1/repos/${repo.repoId}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'user:maya' },
      body: JSON.stringify({ targetGroupId: catB.groupId })
    });
    expect(mayaDenied.status).toBe(403);

    // 3. Cross-tenant move by admin MUST fail with 409 CROSS_TENANT_MOVE
    const crossTenant = await fetch(`${url}/api/v1/repos/${repo.repoId}/move`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ targetGroupId: catOtherTenant.groupId })
    });
    expect(crossTenant.status).toBe(409);

    // 4. Connect Liam (reader of catA only) over SSE -> verify he sees repo initially
    const liamSse = new SseReader();
    await liamSse.connect(`${url}/api/v1/sse?principal=user:liam`);
    const liamSnap = await liamSse.waitFor((f) => f.event === 'snapshot');
    expect((liamSnap.data.aggregated as { totals: { streamCount: number } }).totals.streamCount).toBe(1);

    // 5. Tenant Owner Raul moves repo from catA -> catB -> succeeds AND triggers resync for Liam (visibility lost!)
    const movedRes = await fetch(`${url}/api/v1/repos/${repo.repoId}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'user:raul' },
      body: JSON.stringify({ targetGroupId: catB.groupId })
    });
    expect(movedRes.status).toBe(200);
    const movedBody = (await movedRes.json()) as { repo: { groupId: string } };
    expect(movedBody.repo.groupId).toBe(catB.groupId);

    const liamResync = await liamSse.waitFor((f) => f.event === 'resync');
    expect((liamResync.data.aggregated as { totals: { streamCount: number } }).totals.streamCount).toBe(0);
    await liamSse.close();

    // 6. Now catA is empty -> archiving catA succeeds cleanly!
    const archOk = await fetch(`${url}/api/v1/groups/${catA.groupId}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'user:raul' }
    });
    expect(archOk.status).toBe(200);
  });

  it('streams full RBAC-isolated history beyond the 80-event snapshot cap over SSE (historyMode=window) and powers Splunk time-range resolution', async () => {
    const { url } = await startServer();
    const adminHdr = { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' };

    const t1 = (
      await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'hist-org', name: 'History Org', ownerId: 'user:raul' })
      })
    ).tenant;

    const gPublic = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${t1.tenantId}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'open', name: 'Open', ownerId: 'user:raul' })
      })
    ).group;

    const gSecret = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${t1.tenantId}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'classified', name: 'Classified', ownerId: 'user:raul' })
      })
    ).group;

    await fetch(`${url}/api/v1/groups/${gPublic.groupId}/members/user:liam`, {
      method: 'PUT',
      headers: adminHdr,
      body: JSON.stringify({ role: 'reader' })
    });

    const rPublic = (
      await fetchJson<{ repo: { repoId: string } }>(`${url}/api/v1/groups/${gPublic.groupId}/repos`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'public-stream', name: 'public-stream', ownerId: 'user:raul' })
      })
    ).repo;

    const rSecret = (
      await fetchJson<{ repo: { repoId: string } }>(`${url}/api/v1/groups/${gSecret.groupId}/repos`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'secret-stream', name: 'secret-stream', ownerId: 'user:raul' })
      })
    ).repo;

    // Ingest 105 events into rPublic (exceeding the 25/80-event snapshot recentEvents cap) and 5 into rSecret
    const now = Date.now();
    const pubBatch = [];
    let prev = '0'.repeat(64);
    for (let i = 1; i <= 105; i++) {
      const ts = new Date(now - (120 - i) * 60_000).toISOString();
      const ev = makeHashChainedSourceEvent(prev, i, {
        id: `pub-ev-${i}`,
        timestamp: ts,
        type: 'fs.modified',
        summary: `Historical change #${i}`
      });
      prev = ev.hash;
      pubBatch.push(ev);
    }
    const pubIngest = await fetch(`${url}/api/v1/repos/${rPublic.repoId}/streams/events`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ events: pubBatch })
    });
    expect(pubIngest.status).toBe(202);

    const secBatch = [];
    let secPrev = '0'.repeat(64);
    for (let i = 1; i <= 5; i++) {
      const ev = makeHashChainedSourceEvent(secPrev, i, {
        id: `sec-ev-${i}`,
        timestamp: new Date(now - 30_000).toISOString(),
        type: 'directive.issued',
        summary: `Secret directive #${i}`
      });
      secPrev = ev.hash;
      secBatch.push(ev);
    }
    await fetch(`${url}/api/v1/repos/${rSecret.repoId}/streams/events`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ events: secBatch })
    });

    // Liam opens SSE with historyMode=window&since=0 (Beginning of time)
    const sse = new SseReader();
    await sse.connect(`${url}/api/v1/sse?principal=user:liam&historyMode=window&since=0`);
    const snap = await sse.waitFor((f) => f.event === 'snapshot');
    const complete = await sse.waitFor((f) => f.event === 'history.complete');

    // Verify journalBounds scoped strictly to Liam's authorized repo (105, NOT 110!)
    const jb = snap.data.journalBounds as { totalStreamEvents: number; earliestEventAt: string };
    expect(jb.totalStreamEvents).toBe(105);
    expect(typeof jb.earliestEventAt).toBe('string');

    // Verify ALL 105 historical events were streamed in history.batch and ZERO secret events leaked
    const batches = sse.getAll().filter((f) => f.event === 'history.batch');
    const allStreamed = batches.flatMap(
      (b) => (b.data.events as Array<{ repoId: string; sourceSeq: number }>) || []
    );
    expect(allStreamed.length).toBe(105);
    expect(allStreamed.every((e) => e.repoId === rPublic.repoId)).toBe(true);
    expect(complete.data.deliveredCount).toBe(105);
    expect(complete.data.truncated).toBe(false);

    // Feed frames into real browser modules (time-range.js + stream-store.js) to prove 0ms switching & window filtering
    const timeRangeMod = (await import(new URL('../ui/js/time-range.js', import.meta.url).href)) as {
      DEFAULT_TIME_RANGE: { kind: string; presetId: string };
      resolveTimeRange: (spec: unknown, nowMs: number, bounds?: unknown) => Record<string, unknown>;
      needsHistoryHydration: (bounds: unknown, coverage: unknown) => boolean;
      buildTimelineRulerTicks: (bounds: unknown, width: number) => Array<{ label: string }>;
    };
    const { BridgeStreamStore } = (await import(
      new URL('../ui/js/stream-store.js', import.meta.url).href
    )) as {
      BridgeStreamStore: new (onFlush: () => void) => {
        timeRange: { kind: string; presetId: string };
        applySnapshot: (p: unknown, k?: string) => void;
        applyHistoryBatch: (p: unknown) => void;
        applyHistoryComplete: (p: unknown) => void;
        setTimeRange: (spec: unknown, nowMs?: number) => { needsFetch: boolean };
        computeView: (nowMs?: number) => {
          totals: { totalEvents: number };
          timeWindow: { presetId: string; isAllTime: boolean; isDefault: boolean };
        };
      };
    };

    const store = new BridgeStreamStore(() => {});
    // Default time range MUST be Last 1 minute (`rt-1m`)
    expect(store.timeRange.presetId).toBe('rt-1m');
    store.applySnapshot(snap.data, 'snapshot');
    for (const b of batches) store.applyHistoryBatch(b.data);
    store.applyHistoryComplete(complete.data);

    // Switch to Beginning of Time ('all'): already hydrated since=0 -> 0ms cached switch (`needsFetch === false`)!
    const allRes = store.setTimeRange({ kind: 'preset', presetId: 'all' }, now + 5000);
    expect(allRes.needsFetch).toBe(false);
    const allView = store.computeView(now + 5000);
    expect(allView.timeWindow.isAllTime).toBe(true);
    expect(allView.totals.totalEvents).toBe(105);

    // Verify Splunk custom relative, date-range, datetime-range, and ruler ticks
    const defBounds = timeRangeMod.resolveTimeRange(timeRangeMod.DEFAULT_TIME_RANGE, now);
    expect(defBounds.isDefault).toBe(true);
    expect(defBounds.spanMs).toBe(60_000);
    const ticks1m = timeRangeMod.buildTimelineRulerTicks(defBounds, 600);
    expect(ticks1m[ticks1m.length - 1]?.label).toBe('LIVE');

    const relBeg = timeRangeMod.resolveTimeRange(
      { kind: 'relative', earliestMode: 'beginning', latestMode: 'now' },
      now,
      jb
    );
    expect(relBeg.isAllTime).toBe(true);
    expect(relBeg.querySinceMs).toBe(0);

    const dateBefore = timeRangeMod.resolveTimeRange(
      { kind: 'date-range', mode: 'before', endDate: '2026-12-01' },
      now,
      jb
    );
    expect(dateBefore.isLive).toBe(false);
    expect(dateBefore.querySinceMs).toBe(0);

    const dtRange = timeRangeMod.resolveTimeRange(
      {
        kind: 'datetime-range',
        startIso: new Date(now - 3600_000).toISOString(),
        endIso: new Date(now - 1800_000).toISOString(),
        latestNow: false
      },
      now
    );
    expect(dtRange.isLive).toBe(false);
    expect(
      timeRangeMod.needsHistoryHydration(dtRange, { hydratedSinceMs: now - 60_000, hydratedUntilMs: null })
    ).toBe(true);

    await sse.close();
  });

  it('ingests, projects, fans out over SSE, and constructs hierarchical Subtask & Subprocess trees in BridgeStreamStore', async () => {
    const { url } = await startServer();
    const adminHdr = { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' };

    const t1 = (
      await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'sub-org', name: 'Subtask Org', ownerId: 'user:raul' })
      })
    ).tenant;

    const g1 = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${t1.tenantId}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'agents', name: 'Agents', ownerId: 'user:raul' })
      })
    ).group;

    const repo = (
      await fetchJson<{ repo: { repoId: string } }>(`${url}/api/v1/groups/${g1.groupId}/repos`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'n1-core', name: 'numberone-core', ownerId: 'user:raul' })
      })
    ).repo;

    // Connect SSE BEFORE ingesting live multi-hop subtask/subprocess events
    const sse = new SseReader();
    await sse.connect(`${url}/api/v1/sse?principal=system:admin`);
    const initialSnap = await sse.waitFor((f) => f.event === 'snapshot');

    const now = Date.now();
    const ev1 = makeHashChainedSourceEvent('0'.repeat(64), 1, {
      id: 'sub-ev-1',
      timestamp: new Date(now - 10_000).toISOString(),
      type: 'harness.switched',
      summary: 'Orchestrator started sprint audit',
      correlationId: 'task-root-1',
      payload: {
        agent: {
          id: 'agent-root',
          name: 'Claude Orchestrator',
          role: 'orchestrator',
          kind: 'orchestrator',
          harness: 'claude-code',
          status: 'running',
          rootAgentId: 'agent-root',
          taskStreamId: 'task-root-1'
        },
        taskStream: {
          id: 'task-root-1',
          title: 'Sprint Security Audit',
          kind: 'workflow',
          phase: 'spawn',
          status: 'running',
          agentId: 'agent-root',
          agentName: 'Claude Orchestrator',
          rootTaskStreamId: 'task-root-1',
          harness: 'claude-code',
          progressPct: 35
        }
      }
    });

    const ev2 = makeHashChainedSourceEvent(ev1.hash, 2, {
      id: 'sub-ev-2',
      timestamp: new Date(now - 6_000).toISOString(),
      type: 'harness.switched',
      summary: 'Spawned Security Subagent',
      causationId: ev1.id,
      correlationId: 'task-sub-1',
      payload: {
        agent: {
          id: 'agent-sec',
          name: 'Security Auditor',
          role: 'security',
          kind: 'subagent',
          harness: 'codex',
          status: 'running',
          parentAgentId: 'agent-root',
          rootAgentId: 'agent-root',
          taskStreamId: 'task-sub-1',
          parentTaskStreamId: 'task-root-1'
        },
        taskStream: {
          id: 'task-sub-1',
          title: 'Audit RBAC & Token Flows',
          kind: 'subagent',
          phase: 'spawn',
          status: 'running',
          agentId: 'agent-sec',
          agentName: 'Security Auditor',
          parentTaskStreamId: 'task-root-1',
          parentAgentId: 'agent-root',
          rootTaskStreamId: 'task-root-1',
          harness: 'codex',
          progressPct: 60
        },
        enrichment: {
          applied: true,
          sourceSeq: 12,
          digest: 'enr_sha256_9988776655',
          directivesCount: 2,
          lessonsCount: 5,
          decisionsCount: 3
        }
      }
    });

    const ev3 = makeHashChainedSourceEvent(ev2.hash, 3, {
      id: 'sub-ev-3',
      timestamp: new Date(now - 2_000).toISOString(),
      type: 'exec.started',
      summary: 'Running npm test -- rbac',
      causationId: ev2.id,
      correlationId: 'task-proc-1',
      payload: {
        command: 'npm test -- rbac',
        pid: 41290,
        agent: {
          id: 'agent-proc',
          name: 'Vitest Subprocess',
          role: 'runner',
          kind: 'subprocess',
          harness: 'cli',
          status: 'running',
          parentAgentId: 'agent-sec',
          rootAgentId: 'agent-root',
          taskStreamId: 'task-proc-1',
          parentTaskStreamId: 'task-sub-1',
          pid: 41290,
          command: 'npm test -- rbac'
        },
        taskStream: {
          id: 'task-proc-1',
          title: 'Run RBAC Test Suite',
          kind: 'subprocess',
          phase: 'spawn',
          status: 'running',
          agentId: 'agent-proc',
          agentName: 'Vitest Subprocess',
          parentTaskStreamId: 'task-sub-1',
          parentAgentId: 'agent-sec',
          rootTaskStreamId: 'task-root-1',
          harness: 'cli',
          command: 'npm test -- rbac',
          pid: 41290
        }
      }
    });

    const ingestRes = await fetch(`${url}/api/v1/repos/${repo.repoId}/streams/events`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ events: [ev1, ev2, ev3] })
    });
    expect(ingestRes.status).toBe(202);

    // Wait for live SSE stream.growth carrying activeTaskStream for depth-2 subprocess!
    const growthProc = await sse.waitFor(
      (f) =>
        f.event === 'stream.growth' &&
        (f.data.activeTaskStream as { id?: string } | undefined)?.id === 'task-proc-1'
    );
    const activeTs = growthProc.data.activeTaskStream as {
      id: string;
      depth: number;
      parentTaskStreamId: string;
      command: string;
      pid: number;
    };
    expect(activeTs.depth).toBe(2);
    expect(activeTs.parentTaskStreamId).toBe('task-sub-1');
    expect(activeTs.command).toBe('npm test -- rbac');
    expect(activeTs.pid).toBe(41290);

    // Check REST projection & SHA-256 chain integrity
    const agg = await fetchJson<{
      totals: { activeTasksCount: number; totalTasksCount: number; subprocessesCount: number };
      buckets: Array<{
        streams: Array<{
          metrics: { chainIntegrity: string };
          agents: Array<{ id: string }>;
          taskStreams: Array<{ id: string; depth: number }>;
        }>;
      }>;
    }>(`${url}/api/v1/aggregations`, { headers: adminHdr });
    expect(agg.totals.activeTasksCount).toBe(3);
    expect(agg.totals.totalTasksCount).toBe(3);
    expect(agg.totals.subprocessesCount).toBe(1);
    const s = agg.buckets[0]!.streams[0]!;
    expect(s.metrics.chainIntegrity).toBe('verified');
    expect(s.agents.length).toBe(3);
    expect(s.taskStreams.map((t) => `${t.id}@d${t.depth}`)).toEqual(
      expect.arrayContaining(['task-root-1@d0', 'task-sub-1@d1', 'task-proc-1@d2'])
    );

    // Feed SSE frames into BridgeStreamStore and verify parent -> child -> grandchild tree!
    const { BridgeStreamStore } = (await import(
      new URL('../ui/js/stream-store.js', import.meta.url).href
    )) as {
      BridgeStreamStore: new (onFlush: () => void) => {
        applySnapshot: (p: unknown, k?: string) => void;
        applyStreamGrowth: (p: unknown) => boolean;
        computeView: (nowMs?: number) => {
          totals: { activeTasksCount: number; totalTasksCount: number; subprocessesCount: number };
          visibleStreams: Array<{
            windowTasks: {
              flat: Array<{ id: string; depth: number; enrichment?: { applied: boolean; digest: string } | null }>;
            };
          }>;
        };
      };
    };

    const store = new BridgeStreamStore(() => {});
    store.applySnapshot(initialSnap.data, 'snapshot');
    for (const f of sse.getAll().filter((x) => x.event === 'stream.growth')) {
      store.applyStreamGrowth(f.data);
    }
    const view = store.computeView(now + 1_000);
    expect(view.totals.activeTasksCount).toBe(3);
    expect(view.totals.subprocessesCount).toBe(1);
    const flat = view.visibleStreams[0]!.windowTasks.flat;
    expect(flat.map((t) => `${t.id}@d${t.depth}`)).toEqual([
      'task-root-1@d0',
      'task-sub-1@d1',
      'task-proc-1@d2'
    ]);
    expect(flat[1]?.enrichment?.applied).toBe(true);
    expect(flat[1]?.enrichment?.digest).toBe('enr_sha256_9988776655');

    await sse.close();
  });

  it('supports POST /repos/:repoId/move round-trips under custom --base-path, through BridgeViewerWebProxy, and across full projection replay', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-move-bp-'));
    tempDirs.push(dataDir);
    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      basePath: '/ops/bridge',
      auth: { adminToken: 'bp-admin', allowDevHeaderAuth: true }
    });
    activeServers.push(server);
    const addr = await server.listen();
    const hdr = { 'Content-Type': 'application/json', Authorization: 'Bearer bp-admin' };

    const tenant = (
      await fetchJson<{ tenant: { tenantId: string } }>(`${addr.url}/api/v1/tenants`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'acme-bp', name: 'Acme BP', ownerId: 'user:raul' })
      })
    ).tenant;
    const catA = (
      await fetchJson<{ group: { groupId: string } }>(`${addr.url}/api/v1/tenants/${tenant.tenantId}/groups`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'cat-a', name: 'Category A', ownerId: 'user:raul' })
      })
    ).group;
    const catB = (
      await fetchJson<{ group: { groupId: string } }>(`${addr.url}/api/v1/tenants/${tenant.tenantId}/groups`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'cat-b', name: 'Category B', ownerId: 'user:raul' })
      })
    ).group;
    const repo = (
      await fetchJson<{ repo: { repoId: string } }>(`${addr.url}/api/v1/groups/${catA.groupId}/repos`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'svc-one', name: 'svc-one', ownerId: 'user:raul' })
      })
    ).repo;

    // Start BridgeViewerWebProxy targeting the --base-path server
    const proxy = new BridgeViewerWebProxy({
      targetBridgeUrl: addr.url,
      listenHost: '127.0.0.1',
      listenPort: 0,
      token: 'bp-admin'
    });
    const proxyAddr = await proxy.listen();
    try {
      const sse = new SseReader();
      await sse.connect(`${proxyAddr.url}/api/v1/sse`);
      await sse.waitFor((f) => f.event === 'snapshot');

      // Move Cat A -> Cat B through the viewer proxy -> basePath backend
      const moveToB = await fetch(`${proxyAddr.url}/api/v1/repos/${encodeURIComponent(repo.repoId)}/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetGroupId: catB.groupId })
      });
      expect(moveToB.status).toBe(200);
      expect(((await moveToB.json()) as { repo: { groupId: string } }).repo.groupId).toBe(catB.groupId);

      const topoB = await sse.waitFor(
        (f) => f.event === 'topology.changed' && f.data.type === 'repo.moved' && f.data.groupId === catB.groupId
      );
      expect(topoB.data.repoId).toBe(repo.repoId);

      // Move Cat B -> Cat A directly against --base-path backend
      const moveToA = await fetch(`${addr.url}/api/v1/repos/${encodeURIComponent(repo.repoId)}/move`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ targetGroupId: catA.groupId })
      });
      expect(moveToA.status).toBe(200);
      expect(((await moveToA.json()) as { repo: { groupId: string } }).repo.groupId).toBe(catA.groupId);

      // Move back to Cat B and verify full journal replay preserves Cat B
      const moveBackB = await fetch(`${proxyAddr.url}/api/v1/repos/${encodeURIComponent(repo.repoId)}/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetGroupId: catB.groupId })
      });
      expect(moveBackB.status).toBe(200);

      await engine.hydrateProjection(true);
      expect(engine.projection.repos[repo.repoId]?.groupId).toBe(catB.groupId);
      await sse.close();
    } finally {
      await proxy.close();
    }
  });
});
