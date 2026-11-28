import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

interface ParsedSseEvent {
  id?: string;
  event: string;
  data: unknown;
}

class SseTestClient {
  private readonly controller = new AbortController();
  private readonly events: ParsedSseEvent[] = [];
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

          let splitIdx: number;
          while ((splitIdx = buffer.indexOf('\n\n')) !== -1) {
            const rawFrame = buffer.slice(0, splitIdx);
            buffer = buffer.slice(splitIdx + 2);
            const parsed = this.parseFrame(rawFrame);
            if (parsed) {
              this.events.push(parsed);
              while (this.waiters.length > 0) {
                this.waiters.shift()!();
              }
            }
          }
        }
      } catch {
        // Closed via AbortController
      }
    })();
  }

  public async waitForEvent(
    predicate: (ev: ParsedSseEvent) => boolean,
    timeoutMs = 5000
  ): Promise<ParsedSseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const hit = this.events.find(predicate);
      if (hit) return hit;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for SSE event. Received so far: ${JSON.stringify(this.events.map((e) => e.event))}`
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 250));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  public getEvents(): ParsedSseEvent[] {
    return [...this.events];
  }

  public async close(): Promise<void> {
    this.controller.abort();
    await this.readerPromise?.catch(() => undefined);
  }

  private parseFrame(frame: string): ParsedSseEvent | null {
    const lines = frame.split('\n');
    let id: string | undefined;
    let event = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return null;
    return { id, event, data: JSON.parse(dataLines.join('\n')) };
  }
}

async function startTestServer(adminToken = 'test-admin-secret') {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-http-'));
  tempDirs.push(dataDir);
  const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
  const server = new BridgeHttpServer({
    engine,
    host: '127.0.0.1',
    port: 0,
    auth: { adminToken, allowDevHeaderAuth: false }
  });
  activeServers.push(server);
  const addr = await server.listen();
  return { server, engine, url: addr.url, adminToken };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('HTTP REST API & Real-Time RBAC-Isolated SSE', () => {
  it('authenticates via event-sourced tokens, isolates SSE streams by RBAC, and supports Last-Event-ID resumption', async () => {
    const { url, adminToken } = await startTestServer();

    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`
    };

    // Unauthenticated API access fails with 401
    const unauth = await fetch(`${url}/api/v1/aggregations`);
    expect(unauth.status).toBe(401);

    // Issue scoped API tokens for user:alice (Tenant A) and user:bob (Tenant B)
    const tokAliceRes = await fetch(`${url}/api/v1/tokens`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ principalId: 'user:alice', label: 'alice-key' })
    }).then((r) => r.json() as Promise<{ rawToken: string }>);

    const tokBobRes = await fetch(`${url}/api/v1/tokens`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ principalId: 'user:bob', label: 'bob-key' })
    }).then((r) => r.json() as Promise<{ rawToken: string }>);

    // Create Tenant A (owned by alice) + Group + Repo
    const tA = await fetch(`${url}/api/v1/tenants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAliceRes.rawToken}` },
      body: JSON.stringify({ slug: 'tenant-a', name: 'Tenant A' })
    }).then((r) => r.json() as Promise<{ tenant: { tenantId: string } }>);

    const gA = await fetch(`${url}/api/v1/tenants/${tA.tenant.tenantId}/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAliceRes.rawToken}` },
      body: JSON.stringify({ slug: 'group-a', name: 'Group A' })
    }).then((r) => r.json() as Promise<{ group: { groupId: string } }>);

    const rA = await fetch(`${url}/api/v1/groups/${gA.group.groupId}/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAliceRes.rawToken}` },
      body: JSON.stringify({ slug: 'repo-a', name: 'Repo A' })
    }).then((r) => r.json() as Promise<{ repo: { repoId: string } }>);

    // Connect Alice & Bob concurrently to SSE
    const aliceSse = new SseTestClient();
    const bobSse = new SseTestClient();
    await aliceSse.connect(`${url}/api/v1/sse?groupBy=tenant&token=${encodeURIComponent(tokAliceRes.rawToken)}`);
    await bobSse.connect(`${url}/api/v1/sse?groupBy=tenant&token=${encodeURIComponent(tokBobRes.rawToken)}`);

    const aliceSnap = await aliceSse.waitForEvent((e) => e.event === 'snapshot');
    const bobSnap = await bobSse.waitForEvent((e) => e.event === 'snapshot');

    expect((aliceSnap.data as { aggregated: { totals: { streamCount: number } } }).aggregated.totals.streamCount).toBe(1);
    expect((bobSnap.data as { aggregated: { totals: { streamCount: number } } }).aggregated.totals.streamCount).toBe(0);

    // Ingest a live Number One event into Repo A -> Alice gets stream.growth, Bob gets NOTHING
    const ingestRes = await fetch(`${url}/api/v1/repos/${rA.repo.repoId}/streams/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAliceRes.rawToken}` },
      body: JSON.stringify({
        type: 'lesson.captured',
        harness: 'antigravity',
        summary: 'Private lesson inside Tenant A'
      })
    });
    expect(ingestRes.status).toBe(202);

    const growth = await aliceSse.waitForEvent((e) => e.event === 'stream.growth');
    const growthData = growth.data as {
      bridgeSeq: number;
      repoId: string;
      streamEvent: { summary: string };
      metrics: { totalEvents: number };
    };
    expect(growthData.repoId).toBe(rA.repo.repoId);
    expect(growthData.streamEvent.summary).toBe('Private lesson inside Tenant A');
    expect(growthData.metrics.totalEvents).toBe(1);

    // Verify Bob did not receive any stream.growth frame from Tenant A
    await new Promise((r) => setTimeout(r, 150));
    expect(bobSse.getEvents().filter((e) => e.event === 'stream.growth')).toHaveLength(0);

    // Grant Bob Repo Reader on Repo A -> Bob immediately receives resync with Repo A visible!
    await fetch(`${url}/api/v1/repos/${rA.repo.repoId}/members/user:bob`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAliceRes.rawToken}` },
      body: JSON.stringify({ role: 'reader' })
    });
    const bobResync = await bobSse.waitForEvent((e) => e.event === 'resync');
    expect((bobResync.data as { aggregated: { totals: { streamCount: number } } }).aggregated.totals.streamCount).toBe(1);

    // Test Last-Event-ID catch-up on reconnect
    const missedCursor = growthData.bridgeSeq;
    await aliceSse.close();

    // Emit another event while Alice is disconnected
    await fetch(`${url}/api/v1/repos/${rA.repo.repoId}/streams/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAliceRes.rawToken}` },
      body: JSON.stringify({
        type: 'git.commit',
        harness: 'git-hook',
        summary: 'Commit while reconnecting'
      })
    });

    const aliceReconnected = new SseTestClient();
    await aliceReconnected.connect(
      `${url}/api/v1/sse?groupBy=owner&token=${encodeURIComponent(tokAliceRes.rawToken)}`,
      { 'Last-Event-ID': String(missedCursor) }
    );
    const caughtUp = await aliceReconnected.waitForEvent(
      (e) =>
        e.event === 'stream.growth' &&
        (e.data as { streamEvent?: { summary?: string } }).streamEvent?.summary ===
          'Commit while reconnecting'
    );
    expect(caughtUp).toBeDefined();

    // Verify journal integrity endpoint & static UI asset serving
    const verifyRes = await fetch(`${url}/api/v1/integrity/verify`, {
      method: 'POST',
      headers: adminHeaders
    }).then((r) => r.json() as Promise<{ valid: boolean; totalEvents: number }>);
    expect(verifyRes.valid).toBe(true);
    expect(verifyRes.totalEvents).toBeGreaterThanOrEqual(8);

    const uiHtml = await fetch(`${url}/`).then((r) => r.text());
    expect(uiHtml).toContain('Number One Bridge');

    // Verify path traversal is blocked on static UI handler
    const traversalRes = await fetch(`${url}/..%2fpackage.json`);
    expect([403, 404]).toContain(traversalRes.status);

    await aliceReconnected.close();
    await bobSse.close();
  });

  it('coalesces slow SSE consumers under backpressure to a resync snapshot without blocking', async () => {
    const { EventEmitter } = await import('node:events');
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-bp-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({
      dataDir,
      sse: { heartbeatMs: 60_000, maxClientQueue: 16 }
    });
    await engine.start();

    const admin = {
      principalId: 'system:admin',
      displayName: 'Admin',
      isSystemAdmin: true,
      authMethod: 'admin_token' as const
    };
    const { tenant } = await engine.createTenant(admin, { slug: 'bp-org', name: 'BP Org' });
    const { group } = await engine.createGroup(admin, tenant.tenantId, { slug: 'bp-grp', name: 'BP Grp' });
    const { repo } = await engine.registerRepo(admin, group.groupId, { slug: 'bp-repo', name: 'BP Repo' });

    const writtenFrames: string[] = [];
    let stalled = false;
    const fakeReq = new EventEmitter();
    const fakeRes = Object.assign(new EventEmitter(), {
      statusCode: 200,
      writableEnded: false,
      destroyed: false,
      setHeader: () => undefined,
      flushHeaders: () => undefined,
      write: (chunk: string) => {
        writtenFrames.push(chunk);
        return !stalled;
      },
      end: () => {
        fakeRes.writableEnded = true;
      }
    });

    await engine.sseHub.handleConnection(
      fakeReq as unknown as import('node:http').IncomingMessage,
      fakeRes as unknown as import('node:http').ServerResponse,
      admin,
      { groupBy: 'tenant' }
    );

    // Trigger socket backpressure on the next write, then flood 30 events (> maxClientQueue=16)
    stalled = true;
    for (let i = 0; i < 30; i++) {
      await engine.ingestStreamEvents(admin, repo.repoId, {
        type: 'fs.modified',
        summary: `Burst write #${i}`
      });
    }
    // Wait for setImmediate fan-out ticks
    await new Promise((r) => setTimeout(r, 80));

    const statsBeforeDrain = engine.sseHub.getStats();
    expect(statsBeforeDrain.totalDroppedFrames).toBeGreaterThan(0);

    // Socket recovers and emits drain -> slow client receives coalesced `event: resync`
    stalled = false;
    fakeRes.emit('drain');
    const resyncFrames = writtenFrames.filter((f) => f.includes('event: resync'));
    expect(resyncFrames.length).toBeGreaterThanOrEqual(1);

    await engine.stop();
  });

  it('enforces zero synchronous filesystem I/O across src/ (non-blocking fitness test)', async () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const syncCallRx = /\b(?:readFileSync|writeFileSync|appendFileSync|readdirSync|statSync|mkdirSync|renameSync|existsSync|unlinkSync|rmSync)\b/;
    const violations: string[] = [];

    async function walk(dir: string): Promise<void> {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.name.endsWith('.ts')) {
          const content = await fsp.readFile(full, 'utf8');
          if (syncCallRx.test(content)) {
            violations.push(path.relative(srcRoot, full));
          }
        }
      }
    }

    await walk(srcRoot);
    expect(violations).toEqual([]);
  });
});
