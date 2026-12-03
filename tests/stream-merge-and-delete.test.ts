import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';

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

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  const body = (await res.json()) as T;
  return { status: res.status, body };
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
    harness: fields.harness ?? 'antigravity',
    sessionId: fields.sessionId ?? 'sess-merge-01',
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
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-merge-'));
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
  return { server, engine, dataDir, url: addr.url };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Stream Merge, Stream Delete & Duplicate Workspace Prevention', () => {
  it('merges duplicate streams with deduplication, metadata inheritance, deterministic cold replay/snapshot reload, and SSE window replay', async () => {
    const { url, engine, dataDir } = await startServer();
    const adminHdr = { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' };

    const { body: tRes } = await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ slug: 'shadow', name: 'SHADOW', ownerId: 'user:raul' })
    });
    const tenantId = tRes.tenant.tenantId;

    const { body: gARes } = await fetchJson<{ group: { groupId: string } }>(
      `${url}/api/v1/tenants/${tenantId}/groups`,
      {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'general', name: 'General', ownerId: 'user:raul' })
      }
    );
    const catA = gARes.group.groupId;

    const { body: gBRes } = await fetchJson<{ group: { groupId: string } }>(
      `${url}/api/v1/tenants/${tenantId}/groups`,
      {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'games', name: 'Games', ownerId: 'user:raul' })
      }
    );
    const catB = gBRes.group.groupId;

    // Source has workspaceId, remoteUrl, and legacy tag; Target lacks workspaceId/remoteUrl
    const { body: srcRes } = await fetchJson<{ repo: { repoId: string } }>(
      `${url}/api/v1/groups/${catA}/repos`,
      {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({
          slug: 'project-survive',
          name: 'Project Survive',
          ownerId: 'user:raul',
          workspaceId: 'ws-project-survive-01',
          remoteUrl: 'https://github.com/Shadow-Software-Platform/project-survive',
          tags: ['unity', 'legacy']
        })
      }
    );
    const sourceRepoId = srcRes.repo.repoId;

    const { body: tgtRes } = await fetchJson<{ repo: { repoId: string } }>(
      `${url}/api/v1/groups/${catB}/repos`,
      {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({
          slug: 'project-survive',
          name: 'Project Survive',
          ownerId: 'user:raul',
          tags: ['unity', 'active']
        })
      }
    );
    const targetRepoId = tgtRes.repo.repoId;

    const t0 = '2026-04-01T10:00:00.000Z';
    const t1 = '2026-04-01T11:00:00.000Z';
    const t2 = '2026-04-01T12:00:00.000Z';
    const t3 = '2026-04-01T13:00:00.000Z';

    const evSrcEarly = makeHashChainedSourceEvent('0'.repeat(64), 1, {
      id: 'ev-src-early',
      timestamp: t0,
      type: 'lesson.captured',
      summary: 'Earliest lesson from legacy duplicate stream'
    });
    const evShared = makeHashChainedSourceEvent(evSrcEarly.hash, 2, {
      id: 'ev-shared-dup',
      timestamp: t1,
      type: 'git.commit',
      summary: 'Shared commit present in both streams'
    });
    const evSrcTask = makeHashChainedSourceEvent(evShared.hash, 3, {
      id: 'ev-src-task',
      timestamp: t2,
      type: 'exec.completed',
      summary: 'Build verification from source stream',
      payload: {
        agent: { id: 'agent-survive-1', name: 'Unity Builder', kind: 'subagent', status: 'completed' },
        taskStream: {
          id: 'task-build-1',
          title: 'Build Survive Client',
          kind: 'subprocess',
          phase: 'build',
          status: 'completed',
          exitCode: 0,
          durationMs: 1450
        }
      }
    });
    const evTgtLate = makeHashChainedSourceEvent(evShared.hash, 3, {
      id: 'ev-tgt-late',
      timestamp: t3,
      type: 'directive.issued',
      summary: 'Latest directive on target stream'
    });

    // Ingest 3 events into source and 2 events (including shared duplicate) into target
    const srcIngest = await fetch(`${url}/api/v1/repos/${sourceRepoId}/streams/events`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ events: [evSrcEarly, evShared, evSrcTask] })
    });
    expect(srcIngest.status).toBe(202);
    await new Promise((r) => setTimeout(r, 10));

    const tgtIngest = await fetch(`${url}/api/v1/repos/${targetRepoId}/streams/events`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ events: [evShared, evTgtLate] })
    });
    expect(tgtIngest.status).toBe(202);

    const srcBefore = (
      await fetchJson<{ repo: { metrics: { firstActivityAt?: string; lastActivityAt?: string } } }>(
        `${url}/api/v1/repos/${sourceRepoId}`,
        { headers: adminHdr }
      )
    ).body.repo;
    const tgtBefore = (
      await fetchJson<{ repo: { metrics: { firstActivityAt?: string; lastActivityAt?: string } } }>(
        `${url}/api/v1/repos/${targetRepoId}`,
        { headers: adminHdr }
      )
    ).body.repo;
    expect(srcBefore.metrics.firstActivityAt).toBeTruthy();
    expect(tgtBefore.metrics.lastActivityAt).toBeTruthy();
    expect(srcBefore.metrics.firstActivityAt! < tgtBefore.metrics.firstActivityAt!).toBe(true);
    await new Promise((r) => setTimeout(r, 10));

    // Execute Stream Merge (source -> target)
    const mergeCall = await fetchJson<{
      sourceRepoId: string;
      targetRepoId: string;
      repo: {
        repoId: string;
        workspaceId?: string;
        remoteUrl?: string;
        tags: string[];
        metrics: { totalEvents: number; firstActivityAt?: string; lastActivityAt?: string };
        recentEvents: Array<{ sourceEventId: string; ingestedAt: string; sourceTimestamp: string }>;
        agents: Array<{ id: string }>;
        taskStreams: Array<{ id: string }>;
      };
      mergedEventsCount: number;
      duplicateEventsSkipped: number;
    }>(`${url}/api/v1/repos/${sourceRepoId}/merge`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ targetRepoId })
    });

    expect(mergeCall.status).toBe(200);
    expect(mergeCall.body.sourceRepoId).toBe(sourceRepoId);
    expect(mergeCall.body.targetRepoId).toBe(targetRepoId);
    expect(mergeCall.body.mergedEventsCount).toBe(2);
    expect(mergeCall.body.duplicateEventsSkipped).toBe(1);
    expect(mergeCall.body.repo.workspaceId).toBe('ws-project-survive-01');
    expect(mergeCall.body.repo.remoteUrl).toBe(
      'https://github.com/Shadow-Software-Platform/project-survive'
    );
    expect(mergeCall.body.repo.tags).toEqual(['active', 'legacy', 'unity']);
    expect(mergeCall.body.repo.metrics.totalEvents).toBe(4);
    expect(mergeCall.body.repo.metrics.firstActivityAt).toBe(srcBefore.metrics.firstActivityAt);
    expect(mergeCall.body.repo.metrics.lastActivityAt).toBe(tgtBefore.metrics.lastActivityAt);
    expect(mergeCall.body.repo.recentEvents).toHaveLength(4);
    expect(
      mergeCall.body.repo.recentEvents
        .map((e) => ({ id: e.sourceEventId, ts: e.sourceTimestamp }))
        .sort((a, b) => a.ts.localeCompare(b.ts))
    ).toEqual([
      { id: 'ev-src-early', ts: t0 },
      { id: 'ev-shared-dup', ts: t1 },
      { id: 'ev-src-task', ts: t2 },
      { id: 'ev-tgt-late', ts: t3 }
    ]);
    expect(mergeCall.body.repo.agents.some((a) => a.id === 'agent-survive-1')).toBe(true);
    expect(mergeCall.body.repo.taskStreams.some((t) => t.id === 'task-build-1')).toBe(true);

    // Direct GET on source repo reflects archived status and mergedIntoRepoId pointer
    const sourceAfterMerge = await fetchJson<{
      repo: { repoId: string; status: string; mergedIntoRepoId?: string };
    }>(`${url}/api/v1/repos/${sourceRepoId}`, { headers: adminHdr });
    expect(sourceAfterMerge.status).toBe(200);
    expect(sourceAfterMerge.body.repo.status).toBe('archived');
    expect(sourceAfterMerge.body.repo.mergedIntoRepoId).toBe(targetRepoId);

    // Active repo listing excludes archived/merged source; includeArchived=true exposes it
    const activeRepos = await fetchJson<{ repos: Array<{ repoId: string }> }>(
      `${url}/api/v1/repos?tenantId=${tenantId}`,
      { headers: adminHdr }
    );
    expect(activeRepos.body.repos.map((r) => r.repoId)).toEqual([targetRepoId]);

    const allRepos = await fetchJson<{ repos: Array<{ repoId: string; status: string; mergedIntoRepoId?: string }> }>(
      `${url}/api/v1/repos?tenantId=${tenantId}&includeArchived=true`,
      { headers: adminHdr }
    );
    expect(allRepos.body.repos).toHaveLength(2);
    const archivedSource = allRepos.body.repos.find((r) => r.repoId === sourceRepoId);
    expect(archivedSource?.status).toBe('archived');
    expect(archivedSource?.mergedIntoRepoId).toBe(targetRepoId);

    // Aggregations show only 1 active stream with 4 events
    const agg = await fetchJson<{ totals: { streamCount: number; totalEvents: number } }>(
      `${url}/api/v1/aggregations?groupBy=tenant`,
      { headers: adminHdr }
    );
    expect(agg.body.totals.streamCount).toBe(1);
    expect(agg.body.totals.totalEvents).toBe(4);

    // Subsequent authorized ingest into archived/merged source returns 409 REPO_MERGED
    const ingestMerged = await fetchJson<{ error: { code: string; message: string } }>(
      `${url}/api/v1/repos/${sourceRepoId}/streams/events`,
      {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ type: 'lesson.captured', summary: 'Should reject merged stream' })
      }
    );
    expect(ingestMerged.status).toBe(409);
    expect(ingestMerged.body.error.code).toBe('REPO_MERGED');
    expect(ingestMerged.body.error.message).toContain(targetRepoId);

    // Cryptographic SHA-256 journal verification stays valid
    const integrity = await engine.verifyIntegrity();
    expect(integrity.valid).toBe(true);

    // Cold replay (rebuild projection from journal from seq 0) is 100% deterministic
    const rebuildRes = await fetchJson<{ replayedEvents: number; bridgeSeq: number }>(
      `${url}/api/v1/projections/rebuild`,
      { method: 'POST', headers: adminHdr }
    );
    expect(rebuildRes.status).toBe(200);
    expect(rebuildRes.body.replayedEvents).toBeGreaterThan(0);
    expect(rebuildRes.body.bridgeSeq).toBe(rebuildRes.body.replayedEvents);

    const afterRebuild = await fetchJson<{
      repo: {
        workspaceId?: string;
        tags: string[];
        metrics: { totalEvents: number; firstActivityAt?: string; lastActivityAt?: string };
        recentEvents: Array<{ sourceEventId: string; sourceTimestamp: string }>;
      };
    }>(`${url}/api/v1/repos/${targetRepoId}`, { headers: adminHdr });
    expect(afterRebuild.body.repo.workspaceId).toBe('ws-project-survive-01');
    expect(afterRebuild.body.repo.tags).toEqual(['active', 'legacy', 'unity']);
    expect(afterRebuild.body.repo.metrics.totalEvents).toBe(4);
    expect(afterRebuild.body.repo.metrics.firstActivityAt).toBe(srcBefore.metrics.firstActivityAt);
    expect(afterRebuild.body.repo.metrics.lastActivityAt).toBe(tgtBefore.metrics.lastActivityAt);
    expect(afterRebuild.body.repo.recentEvents.map((e) => e.sourceEventId)).toEqual(
      mergeCall.body.repo.recentEvents.map((e) => e.sourceEventId)
    );

    // Save snapshot & hydrate a brand new engine from disk snapshot
    await engine.store.saveSnapshot({
      lastSeq: engine.projection.lastSeq,
      lastHash: engine.projection.lastHash,
      state: engine.projection.toSnapshot()
    });
    const coldEngine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    await coldEngine.start();
    const adminActor = {
      principalId: 'system:admin',
      displayName: 'Admin',
      isSystemAdmin: true,
      authMethod: 'admin_token' as const
    };
    const reloadedTarget = coldEngine.projection.buildRepoStreamView(adminActor, targetRepoId);
    const reloadedSource = coldEngine.projection.buildRepoStreamView(adminActor, sourceRepoId);
    expect(reloadedTarget?.metrics.totalEvents).toBe(4);
    expect(reloadedTarget?.workspaceId).toBe('ws-project-survive-01');
    expect(reloadedTarget?.tags).toEqual(['active', 'legacy', 'unity']);
    expect(reloadedSource?.status).toBe('archived');
    expect(reloadedSource?.mergedIntoRepoId).toBe(targetRepoId);
    await coldEngine.stop();

    // SSE window history replay (All time) streams all 4 merged events for target
    const sse = new SseReader();
    await sse.connect(`${url}/api/v1/sse?historyMode=window&since=0`, {
      Authorization: 'Bearer admin-tok'
    });
    try {
      const complete = await sse.waitFor((f) => f.event === 'history.complete');
      const batches = sse.getAll().filter((f) => f.event === 'history.batch');
      const streamedTargetEvents = batches
        .flatMap((b) => (b.data.events as Array<{ repoId: string; sourceEventId: string; sourceTimestamp: string }>) ?? [])
        .filter((e) => e.repoId === targetRepoId);
      expect(
        streamedTargetEvents
          .map((e) => ({ id: e.sourceEventId, ts: e.sourceTimestamp }))
          .sort((a, b) => a.ts.localeCompare(b.ts))
      ).toEqual([
        { id: 'ev-src-early', ts: t0 },
        { id: 'ev-shared-dup', ts: t1 },
        { id: 'ev-src-task', ts: t2 },
        { id: 'ev-tgt-late', ts: t3 }
      ]);
      expect((complete.data.deliveredCount as number) >= 4).toBe(true);
    } finally {
      await sse.close();
    }
  });

  it('enforces dual RBAC, validation guards, and RBAC-isolated SSE fanout/resync on merge', async () => {
    const { url } = await startServer();
    const adminHdr = { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' };
    const mayaHdr = { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'user:maya' };
    const elenaHdr = { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'user:elena' };

    const t1 = (
      await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'acme', name: 'Acme', ownerId: 'user:raul' })
      })
    ).body.tenant.tenantId;

    const t2 = (
      await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'other', name: 'Other', ownerId: 'user:elena' })
      })
    ).body.tenant.tenantId;

    const catA = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${t1}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'cat-a', name: 'Cat A', ownerId: 'user:maya' })
      })
    ).body.group.groupId;

    const catB = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${t1}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'cat-b', name: 'Cat B', ownerId: 'user:raul' })
      })
    ).body.group.groupId;

    const catOther = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${t2}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'cat-other', name: 'Cat Other', ownerId: 'user:elena' })
      })
    ).body.group.groupId;

    // Grant user:liam reader ONLY on catA (no access to catB)
    await fetch(`${url}/api/v1/groups/${catA}/members/user:liam`, {
      method: 'PUT',
      headers: adminHdr,
      body: JSON.stringify({ role: 'reader' })
    });

    const repoA = (
      await fetchJson<{ repo: { repoId: string } }>(`${url}/api/v1/groups/${catA}/repos`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'dup-a', name: 'Dup Stream', ownerId: 'user:maya' })
      })
    ).body.repo.repoId;

    const repoB = (
      await fetchJson<{ repo: { repoId: string } }>(`${url}/api/v1/groups/${catB}/repos`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'dup-b', name: 'Dup Stream', ownerId: 'user:raul' })
      })
    ).body.repo.repoId;

    const repoOther = (
      await fetchJson<{ repo: { repoId: string } }>(`${url}/api/v1/groups/${catOther}/repos`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'other-stream', name: 'Other Stream', ownerId: 'user:elena' })
      })
    ).body.repo.repoId;

    // Seed 2 events into repoA so merge produces multiple journal entries
    await fetch(`${url}/api/v1/repos/${repoA}/streams/events`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ type: 'lesson.captured', summary: 'Source ev 1' })
    });
    await fetch(`${url}/api/v1/repos/${repoA}/streams/events`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ type: 'git.commit', summary: 'Source ev 2' })
    });

    // 1. Self-merge rejected with 409 SELF_MERGE_DENIED
    const selfRes = await fetchJson<{ error: { code: string } }>(`${url}/api/v1/repos/${repoA}/merge`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ targetRepoId: repoA })
    });
    expect(selfRes.status).toBe(409);
    expect(selfRes.body.error.code).toBe('SELF_MERGE_DENIED');

    // 2. Cross-tenant merge rejected with 409 CROSS_TENANT_MERGE_DENIED
    const crossRes = await fetchJson<{ error: { code: string } }>(`${url}/api/v1/repos/${repoA}/merge`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ targetRepoId: repoOther })
    });
    expect(crossRes.status).toBe(409);
    expect(crossRes.body.error.code).toBe('CROSS_TENANT_MERGE_DENIED');

    // 3. Dual RBAC: user:maya owns repoA but cannot manage repoB -> 403 FORBIDDEN
    const mayaDenied = await fetchJson<{ error: { code: string } }>(`${url}/api/v1/repos/${repoA}/merge`, {
      method: 'POST',
      headers: mayaHdr,
      body: JSON.stringify({ targetRepoId: repoB })
    });
    expect(mayaDenied.status).toBe(403);

    // Grant user:maya reader-only on repoB -> STILL 403 FORBIDDEN
    await fetch(`${url}/api/v1/repos/${repoB}/members/user:maya`, {
      method: 'PUT',
      headers: adminHdr,
      body: JSON.stringify({ role: 'reader' })
    });
    const mayaReaderDenied = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/repos/${repoA}/merge`,
      {
        method: 'POST',
        headers: mayaHdr,
        body: JSON.stringify({ targetRepoId: repoB })
      }
    );
    expect(mayaReaderDenied.status).toBe(403);

    // user:elena has no access to either repoA or repoB -> 403 FORBIDDEN
    const elenaDenied = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/repos/${repoA}/merge`,
      {
        method: 'POST',
        headers: elenaHdr,
        body: JSON.stringify({ targetRepoId: repoB })
      }
    );
    expect(elenaDenied.status).toBe(403);

    // 4. Connect SSE listeners to verify coalesced topology.changed & RBAC-isolated resync
    const adminSse = new SseReader();
    const liamSse = new SseReader();
    const catAScopedSse = new SseReader();
    await adminSse.connect(`${url}/api/v1/sse`, { Authorization: 'Bearer admin-tok' });
    await liamSse.connect(`${url}/api/v1/sse?principal=user:liam`);
    await catAScopedSse.connect(`${url}/api/v1/sse?groupId=${catA}`, {
      Authorization: 'Bearer admin-tok'
    });

    try {
      await adminSse.waitFor((f) => f.event === 'snapshot');
      await liamSse.waitFor((f) => f.event === 'snapshot');
      await catAScopedSse.waitFor((f) => f.event === 'snapshot');

      // Execute merge as Admin
      const merged = await fetchJson<{ mergedEventsCount: number }>(
        `${url}/api/v1/repos/${repoA}/merge`,
        {
          method: 'POST',
          headers: adminHdr,
          body: JSON.stringify({ targetRepoId: repoB })
        }
      );
      expect(merged.status).toBe(200);
      expect(merged.body.mergedEventsCount).toBe(2);

      // Admin receives single coalesced topology.changed (repo.merged) and NO intermediate stream.growth flood
      const adminTopo = await adminSse.waitFor(
        (f) => f.event === 'topology.changed' && f.data.type === 'repo.merged'
      );
      expect((adminTopo.data.payload as { sourceRepoId: string }).sourceRepoId).toBe(repoA);
      expect((adminTopo.data.payload as { targetRepoId: string }).targetRepoId).toBe(repoB);
      expect(adminSse.getAll().filter((f) => f.event === 'stream.growth')).toHaveLength(0);

      // user:liam (who only saw repoA and cannot read repoB) receives RBAC-isolated resync with 0 visible streams
      const liamResync = await liamSse.waitFor((f) => f.event === 'resync');
      const liamAgg = liamResync.data.aggregated as { totals: { streamCount: number }; buckets: unknown[] };
      expect(liamAgg.totals.streamCount).toBe(0);
      expect(liamSse.getAll().some((f) => JSON.stringify(f.data).includes(repoB))).toBe(false);

      // catA-scoped client receives resync removing repoA
      const scopedResync = await catAScopedSse.waitFor((f) => f.event === 'resync');
      const scopedAgg = scopedResync.data.aggregated as { totals: { streamCount: number } };
      expect(scopedAgg.totals.streamCount).toBe(0);

      // Re-merging already-merged source fails with 409 REPO_MERGED
      const remerge = await fetchJson<{ error: { code: string } }>(
        `${url}/api/v1/repos/${repoA}/merge`,
        {
          method: 'POST',
          headers: adminHdr,
          body: JSON.stringify({ targetRepoId: repoB })
        }
      );
      expect(remerge.status).toBe(409);
      expect(remerge.body.error.code).toBe('REPO_MERGED');
    } finally {
      await Promise.all([adminSse.close(), liamSse.close(), catAScopedSse.close()]);
    }
  });

  it('supports DELETE /api/v1/repos/:repoId with RBAC, 409 archived ingest guard, and tenant-wide workspaceId uniqueness', async () => {
    const { url, engine } = await startServer();
    const adminHdr = { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' };
    const readerHdr = { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'user:liam' };

    const tenantId = (
      await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'shadow', name: 'SHADOW', ownerId: 'user:raul' })
      })
    ).body.tenant.tenantId;

    const catA = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${tenantId}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'cat-a', name: 'Cat A', ownerId: 'user:raul' })
      })
    ).body.group.groupId;

    const catB = (
      await fetchJson<{ group: { groupId: string } }>(`${url}/api/v1/tenants/${tenantId}/groups`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ slug: 'cat-b', name: 'Cat B', ownerId: 'user:raul' })
      })
    ).body.group.groupId;

    // Register stream with workspaceId in catA
    const created = await fetchJson<{ repo: { repoId: string } }>(`${url}/api/v1/groups/${catA}/repos`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({
        slug: 'project-survive',
        name: 'Project Survive',
        ownerId: 'user:raul',
        workspaceId: 'ws-survive-unique'
      })
    });
    expect(created.status).toBe(201);
    const repoId = created.body.repo.repoId;

    // Attempting to register duplicate workspaceId in catB (same tenant) is blocked with 409 REPO_WORKSPACE_EXISTS
    const dupWorkspace = await fetchJson<{ error: { code: string; message: string } }>(
      `${url}/api/v1/groups/${catB}/repos`,
      {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({
          slug: 'project-survive',
          name: 'Project Survive',
          ownerId: 'user:raul',
          workspaceId: 'ws-survive-unique'
        })
      }
    );
    expect(dupWorkspace.status).toBe(409);
    expect(dupWorkspace.body.error.code).toBe('REPO_WORKSPACE_EXISTS');

    // Grant user:liam reader role on repo -> DELETE must be rejected with 403
    await fetch(`${url}/api/v1/repos/${repoId}/members/user:liam`, {
      method: 'PUT',
      headers: adminHdr,
      body: JSON.stringify({ role: 'reader' })
    });
    const readerDelete = await fetchJson<{ error: { code: string } }>(`${url}/api/v1/repos/${repoId}`, {
      method: 'DELETE',
      headers: readerHdr
    });
    expect(readerDelete.status).toBe(403);

    // Connect SSE admin listener and delete stream
    const sse = new SseReader();
    await sse.connect(`${url}/api/v1/sse`, { Authorization: 'Bearer admin-tok' });
    try {
      await sse.waitFor((f) => f.event === 'snapshot');

      const delRes = await fetchJson<{ repoId: string; archived: boolean }>(
        `${url}/api/v1/repos/${repoId}`,
        {
          method: 'DELETE',
          headers: adminHdr
        }
      );
      expect(delRes.status).toBe(200);
      expect(delRes.body.repoId).toBe(repoId);
      expect(delRes.body.archived).toBe(true);

      const topo = await sse.waitFor(
        (f) => f.event === 'topology.changed' && f.data.type === 'repo.archived'
      );
      const snap = topo.data.snapshot as { aggregated: { totals: { streamCount: number } } };
      expect(snap.aggregated.totals.streamCount).toBe(0);

      // Deleting again returns 409 ALREADY_ARCHIVED
      const delAgain = await fetchJson<{ error: { code: string } }>(`${url}/api/v1/repos/${repoId}`, {
        method: 'DELETE',
        headers: adminHdr
      });
      expect(delAgain.status).toBe(409);
      expect(delAgain.body.error.code).toBe('ALREADY_ARCHIVED');

      // Authorized ingest to deleted stream returns 409 REPO_ARCHIVED
      const ingestDeleted = await fetchJson<{ error: { code: string } }>(
        `${url}/api/v1/repos/${repoId}/streams/events`,
        {
          method: 'POST',
          headers: adminHdr,
          body: JSON.stringify({ type: 'lesson.captured', summary: 'Blocked on archived repo' })
        }
      );
      expect(ingestDeleted.status).toBe(409);
      expect(ingestDeleted.body.error.code).toBe('REPO_ARCHIVED');

      // Active listing excludes deleted repo; includeArchived=true exposes it
      const listActive = await fetchJson<{ repos: unknown[] }>(`${url}/api/v1/repos?tenantId=${tenantId}`, {
        headers: adminHdr
      });
      expect(listActive.body.repos).toHaveLength(0);

      const listAll = await fetchJson<{ repos: Array<{ repoId: string; status: string }> }>(
        `${url}/api/v1/repos?tenantId=${tenantId}&includeArchived=true`,
        { headers: adminHdr }
      );
      expect(listAll.body.repos).toHaveLength(1);
      expect(listAll.body.repos[0]?.status).toBe('archived');

      // Now that the old stream is archived, registering a fresh stream with the same workspaceId in catB succeeds!
      const recreate = await fetchJson<{ repo: { repoId: string; groupId: string } }>(
        `${url}/api/v1/groups/${catB}/repos`,
        {
          method: 'POST',
          headers: adminHdr,
          body: JSON.stringify({
            slug: 'project-survive',
            name: 'Project Survive',
            ownerId: 'user:raul',
            workspaceId: 'ws-survive-unique'
          })
        }
      );
      expect(recreate.status).toBe(201);
      expect(recreate.body.repo.groupId).toBe(catB);

      const integrity = await engine.verifyIntegrity();
      expect(integrity.valid).toBe(true);
    } finally {
      await sse.close();
    }
  });
});
