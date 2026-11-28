import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NumberOneWorkspaceConnector } from '../src/connector/workspace-connector.js';
import { GENESIS_HASH } from '../src/core/hash.js';
import { NumberOneStreamEvent } from '../src/core/types.js';
import { generateUlid } from '../src/core/ulid.js';
import { computeNumberOneEventHash } from '../src/domain/commands.js';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

async function writeNumberOneEventFile(
  eventsDir: string,
  seq: number,
  prevHash: string,
  summary: string
): Promise<NumberOneStreamEvent> {
  const id = generateUlid();
  const base: Omit<NumberOneStreamEvent, 'hash'> = {
    schemaVersion: 1,
    id,
    seq,
    timestamp: new Date().toISOString(),
    type: seq === 1 ? 'workspace.attached' : 'fs.modified',
    actor: { kind: 'watcher', id: 'n1-watcher', name: 'Number One Watcher' },
    harness: 'watcher',
    sessionId: 'local-session-1',
    summary,
    tags: ['local-n1'],
    affectedPaths: ['src/app.ts'],
    payload: { seq, bytes: 128 },
    blobs: [],
    prevHash
  };
  const event: NumberOneStreamEvent = {
    ...base,
    hash: computeNumberOneEventHash(base)
  };
  const filename = `${String(seq).padStart(8, '0')}-${id}.json`;
  await fsp.writeFile(path.join(eventsDir, filename), JSON.stringify(event, null, 2), 'utf8');
  return event;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('NumberOneWorkspaceConnector (.numberone/ -> Number One Bridge)', () => {
  it('ships real .numberone/stream/events files non-blockingly over HTTP with verified SHA-256 chain', async () => {
    const bridgeDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-conn-data-'));
    const workspaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-conn-ws-'));
    tempDirs.push(bridgeDataDir, workspaceDir);

    const eventsDir = path.join(workspaceDir, '.numberone', 'stream', 'events');
    await fsp.mkdir(eventsDir, { recursive: true });

    const ev1 = await writeNumberOneEventFile(eventsDir, 1, GENESIS_HASH, 'Attached workspace');
    const ev2 = await writeNumberOneEventFile(eventsDir, 2, ev1.hash, 'Modified src/app.ts');

    const engine = new BridgeEngine({ dataDir: bridgeDataDir });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'conn-secret' }
    });
    activeServers.push(server);
    const { url } = await server.listen();

    const admin = {
      principalId: 'system:admin',
      displayName: 'Admin',
      isSystemAdmin: true,
      authMethod: 'admin_token' as const
    };
    const { tenant } = await engine.createTenant(admin, { slug: 'ws-org', name: 'WS Org' });
    const { group } = await engine.createGroup(admin, tenant.tenantId, { slug: 'ws-grp', name: 'WS Grp' });
    const { repo } = await engine.registerRepo(admin, group.groupId, { slug: 'ws-repo', name: 'WS Repo' });

    const connector = new NumberOneWorkspaceConnector({
      workspaceDir,
      target: {
        mode: 'http',
        bridgeUrl: url,
        repoId: repo.repoId,
        token: 'conn-secret'
      }
    });

    const first = await connector.syncOnce();
    expect(first.acceptedCount).toBe(2);
    expect(first.duplicateCount).toBe(0);
    expect(connector.getLastShippedSeq()).toBe(2);

    // Append a 3rd event and sync again — only event #3 is shipped and chain stays verified!
    await writeNumberOneEventFile(eventsDir, 3, ev2.hash, 'Third incremental edit');
    const second = await connector.syncOnce();
    expect(second.acceptedCount).toBe(1);

    const view = engine.getRepoView(admin, repo.repoId);
    expect(view.metrics.totalEvents).toBe(3);
    expect(view.metrics.lastSourceSeq).toBe(3);
    expect(view.metrics.chainIntegrity).toBe('verified');
  });
});
