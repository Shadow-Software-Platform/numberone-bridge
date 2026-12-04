import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AntigravityChatConnector } from '../src/connector/antigravity-connector.js';
import {
  canonicalizeBridgeSlug,
  normalizeEntityNameKey,
  normalizeRemoteUrlKey
} from '../src/domain/commands.js';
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
    sessionId: fields.sessionId ?? 'sess-dedup-01',
    summary: fields.summary,
    affectedPaths: [],
    tags: fields.tags ?? [],
    payload: fields.payload ?? {},
    prevHash
  };
  const hash = crypto.createHash('sha256').update(JSON.stringify(canonicalize(base))).digest('hex');
  return { ...base, hash };
}

async function startServer(dataDirOverride?: string) {
  const dataDir = dataDirOverride ?? (await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-dedup-')));
  if (!dataDirOverride) tempDirs.push(dataDir);
  const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
  const server = new BridgeHttpServer({
    engine,
    host: '127.0.0.1',
    port: 0,
    auth: { adminToken: 'dedup-admin-tok', allowDevHeaderAuth: true }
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

describe('Deduplication, Tenant Archive Cascade, Legacy Ghost Filtering & Tenant Merge', () => {
  it('canonicalizes slugs, names, and remote URLs deterministically in linear time', () => {
    expect(canonicalizeBridgeSlug('Shadow_Software.Platform')).toBe('shadow-software-platform');
    expect(canonicalizeBridgeSlug('shadow--software__platform')).toBe('shadow-software-platform');
    expect(normalizeEntityNameKey('  Shadow   Software\tPlatform  ')).toBe('shadow software platform');
    expect(normalizeRemoteUrlKey('https://user:secret@GitHub.com/Shadow-Software/NumberOne.git/')).toBe(
      'github.com/shadow-software/numberone'
    );
    expect(normalizeRemoteUrlKey('https://github.com/shadow-software/numberone')).toBe(
      'github.com/shadow-software/numberone'
    );
  });

  it('cascade-archives child groups and streams on DELETE /tenants/:id, removes them from REST + SSE, and allows clean re-creation', async () => {
    const { url, engine } = await startServer();
    const hdr = { 'Content-Type': 'application/json', Authorization: 'Bearer dedup-admin-tok' };

    const { body: t1 } = await fetchJson<{ tenant: { tenantId: string; slug: string } }>(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'shadow-platform', name: 'Shadow Platform', ownerId: 'user:raul' })
    });
    const { body: g1 } = await fetchJson<{ group: { groupId: string } }>(
      `${url}/api/v1/tenants/${t1.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'core', name: 'Core', ownerId: 'user:raul' })
      }
    );
    const { body: r1 } = await fetchJson<{ repo: { repoId: string } }>(
      `${url}/api/v1/groups/${g1.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'numberone',
          name: 'Number One',
          ownerId: 'user:raul',
          workspaceId: 'ws-cascade-01',
          remoteUrl: 'https://github.com/Shadow-Software-Platform/numberone.git'
        })
      }
    );
    const ev1 = makeHashChainedSourceEvent('0'.repeat(64), 1, {
      id: 'ev-cascade-1',
      timestamp: new Date().toISOString(),
      type: 'lesson.captured',
      summary: 'Lesson before tenant archive'
    });
    const ingest = await fetchJson(`${url}/api/v1/repos/${r1.repo.repoId}/streams/events`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ events: [ev1] })
    });
    expect(ingest.status).toBe(202);

    // Delete/archive the tenant
    const del = await fetchJson<{ tenant: { status: string }; events: Array<{ type: string }> }>(
      `${url}/api/v1/tenants/${t1.tenant.tenantId}`,
      { method: 'DELETE', headers: hdr }
    );
    expect(del.status).toBe(200);
    expect(del.body.tenant.status).toBe('archived');
    const emittedTypes = del.body.events.map((e) => e.type);
    expect(emittedTypes).toContain('repo.archived');
    expect(emittedTypes).toContain('group.archived');
    expect(emittedTypes[emittedTypes.length - 1]).toBe('tenant.archived');

    // Aggregations, repos list, and SSE snapshot/history must show ZERO ghost tenants, groups, or streams
    const agg = await fetchJson<{ buckets: unknown[] }>(`${url}/api/v1/aggregations?groupBy=tenant`, {
      headers: hdr
    });
    expect(agg.body.buckets).toEqual([]);

    const reposRes = await fetchJson<{ repos: unknown[] }>(`${url}/api/v1/repos`, { headers: hdr });
    expect(reposRes.body.repos).toEqual([]);

    const sse = new SseReader();
    await sse.connect(`${url}/api/v1/sse?groupBy=tenant&historyMode=window&earliest=0`, {
      Authorization: 'Bearer dedup-admin-tok'
    });
    const snap = await sse.waitFor((f) => f.event === 'snapshot');
    const histDone = await sse.waitFor((f) => f.event === 'history.complete');
    await sse.close();

    expect((snap.data.tenants as unknown[]) ?? []).toEqual([]);
    expect((snap.data.groups as unknown[]) ?? []).toEqual([]);
    expect(((snap.data.aggregated as { buckets: unknown[] }).buckets) ?? []).toEqual([]);
    expect(histDone.data.deliveredCount).toBe(0);
    expect(histDone.data.totalMatched).toBe(0);

    // Re-creating the tenant & repo with the same slug, name, workspaceId, and remoteUrl must now succeed cleanly
    const recreateTenant = await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'shadow-platform', name: 'Shadow Platform', ownerId: 'user:raul' })
    });
    expect(recreateTenant.status).toBe(201);
    expect(recreateTenant.body.tenant.tenantId).not.toBe(t1.tenant.tenantId);

    const recreateGroup = await fetchJson<{ group: { groupId: string } }>(
      `${url}/api/v1/tenants/${recreateTenant.body.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'core', name: 'Core', ownerId: 'user:raul' })
      }
    );
    expect(recreateGroup.status).toBe(201);

    const recreateRepo = await fetchJson<{ repo: { repoId: string } }>(
      `${url}/api/v1/groups/${recreateGroup.body.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'numberone',
          name: 'Number One',
          ownerId: 'user:raul',
          workspaceId: 'ws-cascade-01',
          remoteUrl: 'https://github.com/Shadow-Software-Platform/numberone'
        })
      }
    );
    expect(recreateRepo.status).toBe(201);

    // Verify journal integrity & deterministic cold replay
    const integrity = await engine.verifyIntegrity();
    expect(integrity.valid).toBe(true);
    await engine.hydrateProjection(true);
    const activeTenants = Object.values(engine.projection.tenants).filter((t) => t.status === 'active');
    expect(activeTenants).toHaveLength(1);
    expect(activeTenants[0]!.tenantId).toBe(recreateTenant.body.tenant.tenantId);
  });

  it('hides orphaned ghost categories and streams in legacy pre-fix journals where tenant.archived lacked child archive events', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-legacy-ghost-'));
    tempDirs.push(dataDir);

    const { server, engine, url } = await startServer(dataDir);
    const hdr = { 'Content-Type': 'application/json', Authorization: 'Bearer dedup-admin-tok' };

    const { body: tRes } = await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'legacy-corp', name: 'Legacy Corp', ownerId: 'user:raul' })
    });
    const { body: gRes } = await fetchJson<{ group: { groupId: string } }>(
      `${url}/api/v1/tenants/${tRes.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'ops', name: 'Ops', ownerId: 'user:raul' })
      }
    );
    const { body: rRes } = await fetchJson<{ repo: { repoId: string } }>(
      `${url}/api/v1/groups/${gRes.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'ghost-service',
          name: 'Ghost Service',
          ownerId: 'user:raul',
          workspaceId: 'ws-legacy-ghost'
        })
      }
    );
    const ev = makeHashChainedSourceEvent('0'.repeat(64), 1, {
      id: 'ev-ghost-1',
      timestamp: new Date().toISOString(),
      type: 'git.commit',
      summary: 'Commit inside legacy tenant'
    });
    await fetchJson(`${url}/api/v1/repos/${rRes.repo.repoId}/streams/events`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ events: [ev] })
    });

    // Simulate a legacy v0.2.0 journal by appending ONLY raw `tenant.archived` without cascading child archives
    await engine.store.append({
      type: 'tenant.archived',
      actorId: 'system:admin',
      tenantId: tRes.tenant.tenantId,
      ownerId: 'user:raul',
      payload: { tenantId: tRes.tenant.tenantId }
    });
    await server.close();
    activeServers.pop();

    // Boot a brand-new server against the legacy journal
    const restarted = await startServer(dataDir);
    await restarted.engine.hydrateProjection(true);

    // Child repo & group remain status === 'active' in raw records, yet MUST be completely invisible everywhere!
    expect(restarted.engine.projection.repos[rRes.repo.repoId]?.status).toBe('active');
    expect(restarted.engine.projection.groups[gRes.group.groupId]?.status).toBe('active');

    const agg = await fetchJson<{ buckets: unknown[] }>(`${restarted.url}/api/v1/aggregations?groupBy=tenant`, {
      headers: hdr
    });
    expect(agg.body.buckets).toEqual([]);

    const reposList = await fetchJson<{ repos: unknown[] }>(`${restarted.url}/api/v1/repos`, { headers: hdr });
    expect(reposList.body.repos).toEqual([]);

    const groupsList = await fetchJson<{ groups: unknown[] }>(
      `${restarted.url}/api/v1/tenants/${tRes.tenant.tenantId}/groups`,
      { headers: hdr }
    );
    expect(groupsList.body.groups).toEqual([]);

    const sse = new SseReader();
    await sse.connect(`${restarted.url}/api/v1/sse?groupBy=tenant&historyMode=window&earliest=0`, {
      Authorization: 'Bearer dedup-admin-tok'
    });
    const snap = await sse.waitFor((f) => f.event === 'snapshot');
    const histDone = await sse.waitFor((f) => f.event === 'history.complete');
    await sse.close();

    expect((snap.data.tenants as unknown[]) ?? []).toEqual([]);
    expect((snap.data.groups as unknown[]) ?? []).toEqual([]);
    expect(((snap.data.aggregated as { buckets: unknown[] }).buckets) ?? []).toEqual([]);
    expect(histDone.data.deliveredCount).toBe(0);
    expect(histDone.data.totalMatched).toBe(0);

    // Re-registering the same workspaceId in a new active tenant must succeed (ghost does not block!)
    const freshT = await fetchJson<{ tenant: { tenantId: string } }>(`${restarted.url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'legacy-corp', name: 'Legacy Corp', ownerId: 'user:raul' })
    });
    expect(freshT.status).toBe(201);
    const freshG = await fetchJson<{ group: { groupId: string } }>(
      `${restarted.url}/api/v1/tenants/${freshT.body.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'ops', name: 'Ops', ownerId: 'user:raul' })
      }
    );
    const freshR = await fetchJson<{ repo: { repoId: string } }>(
      `${restarted.url}/api/v1/groups/${freshG.body.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'ghost-service',
          name: 'Ghost Service',
          ownerId: 'user:raul',
          workspaceId: 'ws-legacy-ghost'
        })
      }
    );
    expect(freshR.status).toBe(201);
  });

  it('enforces canonical slug, normalized name, global workspaceId/remoteUrl, and email uniqueness across tenants, groups, repos, and principals', async () => {
    const { url } = await startServer();
    const hdr = { 'Content-Type': 'application/json', Authorization: 'Bearer dedup-admin-tok' };

    // 1. Principals: unique email on register & update
    const u1 = await fetchJson<{ principal: { principalId: string } }>(`${url}/api/v1/users`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ principalId: 'user:alice', displayName: 'Alice', email: 'Alice@Example.com' })
    });
    expect(u1.status).toBe(201);

    const uDup = await fetchJson<{ error: { code: string } }>(`${url}/api/v1/users`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ principalId: 'user:alice2', displayName: 'Alice 2', email: 'alice@example.com' })
    });
    expect(uDup.status).toBe(409);
    expect(uDup.body.error.code).toBe('PRINCIPAL_EMAIL_EXISTS');

    const u2 = await fetchJson<{ principal: { principalId: string } }>(`${url}/api/v1/users`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ principalId: 'user:bob', displayName: 'Bob', email: 'bob@example.com' })
    });
    expect(u2.status).toBe(201);

    const u2PatchDup = await fetchJson<{ error: { code: string } }>(`${url}/api/v1/users/user:bob`, {
      method: 'PATCH',
      headers: hdr,
      body: JSON.stringify({ email: 'ALICE@example.com' })
    });
    expect(u2PatchDup.status).toBe(409);
    expect(u2PatchDup.body.error.code).toBe('PRINCIPAL_EMAIL_EXISTS');

    // 2. Tenants: canonical slug & normalized name uniqueness on create & rename
    const t1 = await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'shadow-platform', name: 'Shadow Platform', ownerId: 'user:alice' })
    });
    expect(t1.status).toBe(201);

    const tSlugDup = await fetchJson<{ error: { code: string } }>(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'shadow_platform', name: 'Shadow Other', ownerId: 'user:alice' })
    });
    expect(tSlugDup.status).toBe(409);
    expect(tSlugDup.body.error.code).toBe('TENANT_SLUG_EXISTS');

    const tNameDup = await fetchJson<{ error: { code: string } }>(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'other-slug', name: '  shadow   PLATFORM ', ownerId: 'user:alice' })
    });
    expect(tNameDup.status).toBe(409);
    expect(tNameDup.body.error.code).toBe('TENANT_NAME_EXISTS');

    const t2 = await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'beta-org', name: 'Beta Org', ownerId: 'user:alice' })
    });
    expect(t2.status).toBe(201);

    const t2RenameDup = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/tenants/${t2.body.tenant.tenantId}`,
      {
        method: 'PATCH',
        headers: hdr,
        body: JSON.stringify({ name: 'SHADOW platform' })
      }
    );
    expect(t2RenameDup.status).toBe(409);
    expect(t2RenameDup.body.error.code).toBe('TENANT_NAME_EXISTS');

    // 3. Groups: canonical slug & normalized name uniqueness on create & rename
    const g1 = await fetchJson<{ group: { groupId: string } }>(
      `${url}/api/v1/tenants/${t1.body.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'core-api', name: 'Core API', ownerId: 'user:alice' })
      }
    );
    expect(g1.status).toBe(201);

    const gSlugDup = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/tenants/${t1.body.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'core_api', name: 'Core Different', ownerId: 'user:alice' })
      }
    );
    expect(gSlugDup.status).toBe(409);
    expect(gSlugDup.body.error.code).toBe('GROUP_SLUG_EXISTS');

    const gNameDup = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/tenants/${t1.body.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'another-group', name: 'core   api', ownerId: 'user:alice' })
      }
    );
    expect(gNameDup.status).toBe(409);
    expect(gNameDup.body.error.code).toBe('GROUP_NAME_EXISTS');

    const g2 = await fetchJson<{ group: { groupId: string } }>(
      `${url}/api/v1/tenants/${t2.body.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'core-api', name: 'Core API', ownerId: 'user:alice' })
      }
    );
    expect(g2.status).toBe(201);

    // 4. Repos: global workspaceId & normalized remoteUrl uniqueness across ALL tenants + group-level canonical slug/name
    const r1 = await fetchJson<{ repo: { repoId: string } }>(
      `${url}/api/v1/groups/${g1.body.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'billing-core',
          name: 'Billing Core',
          ownerId: 'user:alice',
          workspaceId: 'ws-global-billing-01',
          remoteUrl: 'https://github.com/Shadow/Billing-Core.git'
        })
      }
    );
    expect(r1.status).toBe(201);

    // Cross-tenant duplicate workspaceId must be rejected!
    const rWsDup = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/groups/${g2.body.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'billing-other',
          name: 'Billing Other',
          ownerId: 'user:alice',
          workspaceId: 'ws-global-billing-01'
        })
      }
    );
    expect(rWsDup.status).toBe(409);
    expect(rWsDup.body.error.code).toBe('REPO_WORKSPACE_EXISTS');

    // Cross-tenant duplicate normalized remoteUrl must be rejected!
    const rRemoteDup = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/groups/${g2.body.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'billing-clone',
          name: 'Billing Clone',
          ownerId: 'user:alice',
          remoteUrl: 'https://GITHUB.COM/shadow/billing-core/'
        })
      }
    );
    expect(rRemoteDup.status).toBe(409);
    expect(rRemoteDup.body.error.code).toBe('REPO_REMOTE_EXISTS');

    // Same-group canonical slug & normalized name conflict must be rejected!
    const rSlugDup = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/groups/${g1.body.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'billing_core',
          name: 'Different Name',
          ownerId: 'user:alice'
        })
      }
    );
    expect(rSlugDup.status).toBe(409);
    expect(rSlugDup.body.error.code).toBe('REPO_SLUG_EXISTS');

    const rNameDup = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/groups/${g1.body.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'billing-v2',
          name: '  billing   CORE ',
          ownerId: 'user:alice'
        })
      }
    );
    expect(rNameDup.status).toBe(409);
    expect(rNameDup.body.error.code).toBe('REPO_NAME_EXISTS');
  });

  it('merges duplicate tenants atomically via POST /tenants/:id/merge with category/stream deduplication, RBAC enforcement, and deterministic cold replay', async () => {
    const { url, engine } = await startServer();
    const hdr = { 'Content-Type': 'application/json', Authorization: 'Bearer dedup-admin-tok' };

    // Target (primary) tenant
    const { body: targetT } = await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'shadow-main', name: 'Shadow Main', ownerId: 'user:raul' })
    });
    // Source (duplicate) tenant
    const { body: sourceT } = await fetchJson<{ tenant: { tenantId: string } }>(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ slug: 'shadow-dup', name: 'Shadow Dup', ownerId: 'user:raul' })
    });

    // Extra member on source tenant should transfer to target
    await fetchJson(`${url}/api/v1/tenants/${sourceT.tenant.tenantId}/members/user:collab`, {
      method: 'PUT',
      headers: hdr,
      body: JSON.stringify({ role: 'member' })
    });

    // Matching category in both tenants (`core` vs `Core`) + unique category (`games`) in source
    const { body: targetCoreG } = await fetchJson<{ group: { groupId: string } }>(
      `${url}/api/v1/tenants/${targetT.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'core', name: 'Core', ownerId: 'user:raul' })
      }
    );
    const { body: sourceCoreG } = await fetchJson<{ group: { groupId: string } }>(
      `${url}/api/v1/tenants/${sourceT.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'core', name: 'Core', ownerId: 'user:raul' })
      }
    );
    const { body: sourceGamesG } = await fetchJson<{ group: { groupId: string } }>(
      `${url}/api/v1/tenants/${sourceT.tenant.tenantId}/groups`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'games', name: 'Games', ownerId: 'user:raul' })
      }
    );
    await fetchJson(`${url}/api/v1/groups/${sourceGamesG.group.groupId}/members/user:gamer`, {
      method: 'PUT',
      headers: hdr,
      body: JSON.stringify({ role: 'writer' })
    });

    // Duplicate repo (same slug `numberone` in both tenants' Core category; source has workspaceId/remoteUrl)
    const { body: targetDupRepo } = await fetchJson<{ repo: { repoId: string } }>(
      `${url}/api/v1/groups/${targetCoreG.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ slug: 'numberone', name: 'Number One', ownerId: 'user:raul', tags: ['primary'] })
      }
    );
    const { body: sourceDupRepo } = await fetchJson<{ repo: { repoId: string } }>(
      `${url}/api/v1/groups/${sourceCoreG.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'numberone',
          name: 'Number One',
          ownerId: 'user:raul',
          workspaceId: 'ws-merged-n1',
          remoteUrl: 'https://github.com/Shadow-Software-Platform/numberone',
          tags: ['legacy']
        })
      }
    );
    // Unique repo in sourceGamesG
    const { body: sourceUniqueRepo } = await fetchJson<{ repo: { repoId: string } }>(
      `${url}/api/v1/groups/${sourceGamesG.group.groupId}/repos`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          slug: 'project-survive',
          name: 'Project Survive',
          ownerId: 'user:raul',
          workspaceId: 'ws-survive-unique'
        })
      }
    );

    const now = Date.now();
    const sharedEv = makeHashChainedSourceEvent('0'.repeat(64), 1, {
      id: 'ev-shared-1',
      timestamp: new Date(now - 30_000).toISOString(),
      type: 'lesson.captured',
      summary: 'Shared lesson in both duplicate streams'
    });
    const sourceOnlyEv = makeHashChainedSourceEvent(sharedEv.hash, 2, {
      id: 'ev-source-only-2',
      timestamp: new Date(now - 20_000).toISOString(),
      type: 'git.commit',
      summary: 'Unique commit in source duplicate stream'
    });
    const targetOnlyEv = makeHashChainedSourceEvent(sharedEv.hash, 2, {
      id: 'ev-target-only-2',
      timestamp: new Date(now - 10_000).toISOString(),
      type: 'directive.issued',
      summary: 'Unique directive in target stream'
    });
    const uniqueGameEv = makeHashChainedSourceEvent('0'.repeat(64), 1, {
      id: 'ev-game-1',
      timestamp: new Date(now - 5_000).toISOString(),
      type: 'fs.created',
      summary: 'Created game map'
    });

    await fetchJson(`${url}/api/v1/repos/${targetDupRepo.repo.repoId}/streams/events`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ events: [sharedEv, targetOnlyEv] })
    });
    await fetchJson(`${url}/api/v1/repos/${sourceDupRepo.repo.repoId}/streams/events`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ events: [sharedEv, sourceOnlyEv] })
    });
    await fetchJson(`${url}/api/v1/repos/${sourceUniqueRepo.repo.repoId}/streams/events`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ events: [uniqueGameEv] })
    });

    // RBAC guard: non-owner cannot merge
    const nonOwnerMerge = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/tenants/${sourceT.tenant.tenantId}/merge`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Bridge-Principal': 'user:collab' },
        body: JSON.stringify({ targetTenantId: targetT.tenant.tenantId })
      }
    );
    expect(nonOwnerMerge.status).toBe(403);

    // Self-merge guard
    const selfMerge = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/tenants/${sourceT.tenant.tenantId}/merge`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ targetTenantId: sourceT.tenant.tenantId })
      }
    );
    expect(selfMerge.status).toBe(409);
    expect(selfMerge.body.error.code).toBe('SELF_MERGE_DENIED');

    // Execute real merge!
    const mergeRes = await fetchJson<{
      sourceTenantId: string;
      targetTenantId: string;
      groupsMerged: number;
      groupsCreated: number;
      reposMerged: number;
      reposMigrated: number;
      mergedEventsCount: number;
      duplicateEventsSkipped: number;
    }>(`${url}/api/v1/tenants/${sourceT.tenant.tenantId}/merge`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ targetTenantId: targetT.tenant.tenantId })
    });
    expect(mergeRes.status).toBe(200);
    expect(mergeRes.body.groupsMerged).toBe(2); // Archived + Core
    expect(mergeRes.body.groupsCreated).toBe(1); // Games
    expect(mergeRes.body.reposMerged).toBe(1); // numberone
    expect(mergeRes.body.reposMigrated).toBe(1); // project-survive
    expect(mergeRes.body.mergedEventsCount).toBe(2); // ev-source-only-2 + ev-game-1
    expect(mergeRes.body.duplicateEventsSkipped).toBe(1); // ev-shared-1

    // Repeat merge must reject with 409 TENANT_MERGED
    const repeatMerge = await fetchJson<{ error: { code: string } }>(
      `${url}/api/v1/tenants/${sourceT.tenant.tenantId}/merge`,
      {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ targetTenantId: targetT.tenant.tenantId })
      }
    );
    expect(repeatMerge.status).toBe(409);
    expect(repeatMerge.body.error.code).toBe('TENANT_MERGED');

    // Verify consolidated target state
    const activeTenants = await fetchJson<{ tenants: Array<{ tenantId: string; members: Record<string, string> }> }>(
      `${url}/api/v1/tenants`,
      { headers: hdr }
    );
    expect(activeTenants.body.tenants).toHaveLength(1);
    expect(activeTenants.body.tenants[0]!.tenantId).toBe(targetT.tenant.tenantId);
    expect(activeTenants.body.tenants[0]!.members['user:collab']).toBe('member');

    const targetRepos = await fetchJson<{
      repos: Array<{
        repoId: string;
        slug: string;
        workspaceId?: string;
        remoteUrl?: string;
        tags: string[];
        metrics: { totalEvents: number };
      }>;
    }>(`${url}/api/v1/repos?tenantId=${targetT.tenant.tenantId}`, { headers: hdr });
    expect(targetRepos.body.repos).toHaveLength(2);

    const mergedN1 = targetRepos.body.repos.find((r) => r.slug === 'numberone')!;
    expect(mergedN1.metrics.totalEvents).toBe(3); // shared + targetOnly + sourceOnly (zero duplicates!)
    expect(mergedN1.workspaceId).toBe('ws-merged-n1');
    expect(mergedN1.remoteUrl).toBe('https://github.com/Shadow-Software-Platform/numberone');
    expect(mergedN1.tags).toEqual(['legacy', 'primary']);

    const migratedGame = targetRepos.body.repos.find((r) => r.slug === 'project-survive')!;
    expect(migratedGame.workspaceId).toBe('ws-survive-unique');
    expect(migratedGame.metrics.totalEvents).toBe(1);

    // Journal integrity & deterministic cold replay
    const integrity = await engine.verifyIntegrity();
    expect(integrity.valid).toBe(true);
    const snapshotBefore = JSON.stringify(engine.projection.toSnapshot());
    await engine.hydrateProjection(true);
    const snapshotAfter = JSON.stringify(engine.projection.toSnapshot());
    expect(snapshotAfter).toBe(snapshotBefore);
  });

  it('deduplicates AntigravityChatConnector lightweight turns via deterministic sourceEventId even after watcher state deletion', async () => {
    const { url, engine } = await startServer();
    const brainDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-dedup-brain-'));
    const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-ag-dedup-state-'));
    tempDirs.push(brainDir, stateDir);

    const stateFile = path.join(stateDir, 'antigravity-watcher-state.json');
    const logsDir = path.join(brainDir, 'conv-idempotent-1', '.system_generated', 'logs');
    await fsp.mkdir(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, 'transcript.jsonl');
    await fsp.writeFile(
      transcriptFile,
      [
        JSON.stringify({ role: 'user', content: 'Check duplicate tenant bug', timestamp: '2026-12-03T10:00:00Z' }),
        JSON.stringify({ role: 'assistant', content: 'Found root cause and fixed it.', timestamp: '2026-12-03T10:00:05Z' })
      ].join('\n') + '\n',
      'utf8'
    );

    const admin = {
      principalId: 'system:admin',
      displayName: 'Admin',
      isSystemAdmin: true,
      authMethod: 'admin_token' as const
    };
    const { tenant } = await engine.createTenant(admin, {
      slug: 'shadow-ag',
      name: 'Shadow AG',
      ownerId: 'user:raul'
    });
    const { group } = await engine.createGroup(admin, tenant.tenantId, {
      slug: 'antigravity',
      name: 'Antigravity',
      ownerId: 'user:raul'
    });
    const { repo } = await engine.registerRepo(admin, group.groupId, {
      slug: 'antigravity-chats',
      name: 'Antigravity Chats',
      ownerId: 'user:raul'
    });

    const makeConnector = () =>
      new AntigravityChatConnector({
        brainDirs: [brainDir],
        stateFile,
        defaultHumanId: 'user:raul',
        defaultHumanName: 'raul',
        target: {
          mode: 'http',
          bridgeUrl: url,
          repoId: repo.repoId,
          token: 'dedup-admin-tok'
        }
      });

    const first = await makeConnector().syncOnce();
    expect(first.acceptedCount).toBe(2);
    expect(first.duplicateCount).toBe(0);

    // Wipe watcher state file completely (simulating restart/reinstall or overlapping watcher process)
    await fsp.rm(stateFile, { force: true });

    const second = await makeConnector().syncOnce();
    expect(second.acceptedCount).toBe(0);
    expect(second.duplicateCount).toBe(2);
    expect(engine.projection.repos[repo.repoId]?.metrics.totalEvents).toBe(2);
  });
});
