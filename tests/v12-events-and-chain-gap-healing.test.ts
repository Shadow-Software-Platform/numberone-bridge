import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GENESIS_HASH, hashObject } from '../src/core/hash.js';
import {
  AuthenticatedPrincipal,
  NUMBERONE_EVENT_TYPES,
  NumberOneEventType,
  NumberOneStreamEvent,
  classifyNumberOneEvent
} from '../src/core/types.js';
import { generateUlid } from '../src/core/ulid.js';
import { computeNumberOneEventHash } from '../src/domain/commands.js';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { PROJECTION_SCHEMA_VERSION, SerializedBridgeProjection } from '../src/projections/bridge-projection.js';
import { BridgeHttpServer } from '../src/server/http-server.js';

const ADMIN: AuthenticatedPrincipal = {
  principalId: 'system:admin',
  displayName: 'System Admin',
  isSystemAdmin: true,
  authMethod: 'admin_token'
};

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

async function makeTempDir(prefix = 'n1-bridge-v12-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSignedEvent(
  seq: number,
  prevHash: string,
  overrides: Partial<Omit<NumberOneStreamEvent, 'hash'>> = {}
): NumberOneStreamEvent {
  const base: Omit<NumberOneStreamEvent, 'hash'> = {
    schemaVersion: 1,
    id: overrides.id ?? generateUlid(),
    seq,
    timestamp: overrides.timestamp ?? new Date(Date.UTC(2026, 11, 7, 12, 0, seq)).toISOString(),
    type: (overrides.type ?? 'fs.modified') as NumberOneEventType,
    actor: overrides.actor ?? { kind: 'numberone', id: 'numberone', name: 'Number One' },
    harness: overrides.harness ?? 'cli',
    sessionId: overrides.sessionId ?? 'sess-v12-test',
    summary: overrides.summary ?? `Event #${seq}`,
    tags: overrides.tags ?? [],
    affectedPaths: overrides.affectedPaths ?? [],
    payload: overrides.payload ?? {},
    blobs: overrides.blobs ?? [],
    prevHash
  };
  return { ...base, hash: computeNumberOneEventHash(base) };
}

function buildChainedSequence(types: NumberOneEventType[]): NumberOneStreamEvent[] {
  const out: NumberOneStreamEvent[] = [];
  let prev = GENESIS_HASH;
  for (let i = 0; i < types.length; i++) {
    const ev = makeSignedEvent(i + 1, prev, {
      type: types[i],
      summary: `Chained ${types[i]} #${i + 1}`,
      payload: { step: i + 1, kind: types[i] }
    });
    out.push(ev);
    prev = ev.hash;
  }
  return out;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Number One v1.2 event types & cryptographic chain gap healing', () => {
  it('supports all 51 n1 v1.2 event types including whitepaper.* and release.* over HTTP API', async () => {
    expect(NUMBERONE_EVENT_TYPES).toHaveLength(51);
    expect(NUMBERONE_EVENT_TYPES).toContain('whitepaper.synced');
    expect(NUMBERONE_EVENT_TYPES).toContain('whitepaper.verified');
    expect(NUMBERONE_EVENT_TYPES).toContain('release.published');
    expect(NUMBERONE_EVENT_TYPES).toContain('release.applied');

    expect(classifyNumberOneEvent('whitepaper.synced')).toBe('sync');
    expect(classifyNumberOneEvent('whitepaper.verified')).toBe('sync');
    expect(classifyNumberOneEvent('release.published')).toBe('sync');
    expect(classifyNumberOneEvent('release.applied')).toBe('sync');

    const dataDir = await makeTempDir();
    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      auth: { adminToken: 'test-admin-secret-v12' }
    });
    activeServers.push(server);
    const addr = await server.listen();

    const headers = {
      Authorization: 'Bearer test-admin-secret-v12',
      'Content-Type': 'application/json'
    };

    const tRes = await fetch(`${addr.url}/api/v1/tenants`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slug: 'v12-org', name: 'V12 Org' })
    });
    expect(tRes.status).toBe(201);
    const { tenant } = (await tRes.json()) as { tenant: { tenantId: string } };

    const gRes = await fetch(`${addr.url}/api/v1/tenants/${tenant.tenantId}/groups`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slug: 'core', name: 'Core' })
    });
    expect(gRes.status).toBe(201);
    const { group } = (await gRes.json()) as { group: { groupId: string } };

    const rRes = await fetch(`${addr.url}/api/v1/groups/${group.groupId}/repos`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slug: 'vectorux', name: 'VectorUX' })
    });
    expect(rRes.status).toBe(201);
    const { repo } = (await rRes.json()) as { repo: { repoId: string } };

    const chain = buildChainedSequence([
      'workspace.attached',
      'whitepaper.synced',
      'whitepaper.verified',
      'release.published',
      'release.applied'
    ]);

    const ingestRes = await fetch(`${addr.url}/api/v1/repos/${repo.repoId}/streams/events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ events: chain })
    });
    expect(ingestRes.status).toBe(202);
    const ingestBody = (await ingestRes.json()) as {
      acceptedCount: number;
      duplicateCount: number;
      metrics: {
        totalEvents: number;
        lastSourceSeq: number;
        chainIntegrity: string;
        chainDiscontinuities: number;
        eventCountsByCategory: Record<string, number>;
        eventCountsByType: Record<string, number>;
      };
    };

    expect(ingestBody.acceptedCount).toBe(5);
    expect(ingestBody.duplicateCount).toBe(0);
    expect(ingestBody.metrics.totalEvents).toBe(5);
    expect(ingestBody.metrics.lastSourceSeq).toBe(5);
    expect(ingestBody.metrics.chainIntegrity).toBe('verified');
    expect(ingestBody.metrics.chainDiscontinuities).toBe(0);
    expect(ingestBody.metrics.eventCountsByCategory.workspace).toBe(1);
    expect(ingestBody.metrics.eventCountsByCategory.sync).toBe(4);
    expect(ingestBody.metrics.eventCountsByType['whitepaper.synced']).toBe(1);
    expect(ingestBody.metrics.eventCountsByType['whitepaper.verified']).toBe(1);
    expect(ingestBody.metrics.eventCountsByType['release.published']).toBe(1);
    expect(ingestBody.metrics.eventCountsByType['release.applied']).toBe(1);
  });

  it('heals multi-hole gap_detected streams back to verified when missing whitepaper/release events are backfilled out-of-order', async () => {
    const dataDir = await makeTempDir();
    const engine = new BridgeEngine({ dataDir });
    await engine.start();

    const { tenant } = await engine.createTenant(ADMIN, { slug: 'heal-org', name: 'Heal Org' });
    const { group } = await engine.createGroup(ADMIN, tenant.tenantId, { slug: 'g1', name: 'G1' });
    const { repo } = await engine.registerRepo(ADMIN, group.groupId, { slug: 'r1', name: 'R1' });

    const chain = buildChainedSequence([
      'workspace.attached',
      'fs.created',
      'whitepaper.synced',   // hole #1 (seq 3)
      'git.commit',
      'release.published',   // hole #2 (seq 5)
      'git.push'
    ]);

    // Simulate legacy Bridge skipping seq 3 and seq 5
    const initial = await engine.ingestStreamEvents(ADMIN, repo.repoId, {
      events: [chain[0]!, chain[1]!, chain[3]!, chain[5]!]
    });
    expect(initial.acceptedCount).toBe(4);
    expect(initial.metrics.totalEvents).toBe(4);
    expect(initial.metrics.lastSourceSeq).toBe(6);
    expect(initial.metrics.chainIntegrity).toBe('gap_detected');
    expect(initial.metrics.chainDiscontinuities).toBe(2);

    // Backfill hole #2 (seq 5) first — hole #1 (seq 3) still open -> must stay gap_detected
    const partial = await engine.ingestStreamEvents(ADMIN, repo.repoId, { events: [chain[4]!] });
    expect(partial.acceptedCount).toBe(1);
    expect(partial.metrics.totalEvents).toBe(5);
    expect(partial.metrics.lastSourceSeq).toBe(6);
    expect(partial.metrics.chainIntegrity).toBe('gap_detected');

    // Backfill hole #1 (seq 3) — entire 1..6 chain is now cryptographically contiguous from GENESIS_HASH
    const healed = await engine.ingestStreamEvents(ADMIN, repo.repoId, { events: [chain[2]!] });
    expect(healed.acceptedCount).toBe(1);
    expect(healed.metrics.totalEvents).toBe(6);
    expect(healed.metrics.lastSourceSeq).toBe(6);
    expect(healed.metrics.chainIntegrity).toBe('verified');
    expect(healed.metrics.chainDiscontinuities).toBe(0);

    // Idempotent full re-push of 1..6 keeps verified state with 0 accepted, 6 duplicates
    const dup = await engine.ingestStreamEvents(ADMIN, repo.repoId, { events: chain });
    expect(dup.acceptedCount).toBe(0);
    expect(dup.duplicateCount).toBe(6);
    expect(dup.metrics.totalEvents).toBe(6);
    expect(dup.metrics.chainIntegrity).toBe('verified');
    expect(dup.metrics.chainDiscontinuities).toBe(0);

    await engine.stop();
  });

  it('heals consecutive multi-event holes in one batch and out-of-order genesis (seq 1) backfill', async () => {
    const dataDir = await makeTempDir();
    const engine = new BridgeEngine({ dataDir });
    await engine.start();

    const { tenant } = await engine.createTenant(ADMIN, { slug: 'batch-heal', name: 'Batch Heal' });
    const { group } = await engine.createGroup(ADMIN, tenant.tenantId, { slug: 'g1', name: 'G1' });
    const { repo: rConsec } = await engine.registerRepo(ADMIN, group.groupId, { slug: 'consec', name: 'Consec' });
    const { repo: rGenesis } = await engine.registerRepo(ADMIN, group.groupId, { slug: 'genesis', name: 'Genesis' });

    // Consecutive holes at seq 2 & seq 3 backfilled in a single batch
    const c1 = buildChainedSequence([
      'workspace.attached',
      'whitepaper.synced',
      'whitepaper.verified',
      'git.commit'
    ]);
    await engine.ingestStreamEvents(ADMIN, rConsec.repoId, { events: [c1[0]!, c1[3]!] });
    expect(engine.projection.repos[rConsec.repoId]!.metrics.chainIntegrity).toBe('gap_detected');

    const resConsec = await engine.ingestStreamEvents(ADMIN, rConsec.repoId, {
      events: [c1[1]!, c1[2]!]
    });
    expect(resConsec.acceptedCount).toBe(2);
    expect(resConsec.metrics.chainIntegrity).toBe('verified');
    expect(resConsec.metrics.chainDiscontinuities).toBe(0);
    const backfilledViews = engine.projection.repos[rConsec.repoId]!.recentEvents.filter(
      (ev) => ev.sourceSeq === 2 || ev.sourceSeq === 3
    );
    expect(backfilledViews).toHaveLength(2);
    expect(backfilledViews.every((ev) => ev.chainStatus === 'verified')).toBe(true);

    // Out-of-order genesis: seq 2 & seq 3 arrive before seq 1
    const c2 = buildChainedSequence(['workspace.attached', 'fs.created', 'git.commit']);
    await engine.ingestStreamEvents(ADMIN, rGenesis.repoId, { events: [c2[1]!, c2[2]!] });
    expect(engine.projection.repos[rGenesis.repoId]!.metrics.chainIntegrity).toBe('gap_detected');

    const resGen = await engine.ingestStreamEvents(ADMIN, rGenesis.repoId, { events: [c2[0]!] });
    expect(resGen.acceptedCount).toBe(1);
    expect(resGen.metrics.chainIntegrity).toBe('verified');
    expect(resGen.metrics.chainDiscontinuities).toBe(0);

    await engine.stop();
  });

  it('auto-upgrades legacy v1 snapshots on restart, heals after backfill, and matches cold journal replay', async () => {
    const dataDir = await makeTempDir();
    const engine1 = new BridgeEngine({ dataDir });
    await engine1.start();

    const { tenant } = await engine1.createTenant(ADMIN, { slug: 'snap-org', name: 'Snap Org' });
    const { group } = await engine1.createGroup(ADMIN, tenant.tenantId, { slug: 'g1', name: 'G1' });
    const { repo } = await engine1.registerRepo(ADMIN, group.groupId, { slug: 'r1', name: 'R1' });

    const chain = buildChainedSequence([
      'workspace.attached',
      'fs.created',
      'whitepaper.synced',
      'git.commit'
    ]);
    await engine1.ingestStreamEvents(ADMIN, repo.repoId, { events: [chain[0]!, chain[1]!, chain[3]!] });
    expect(engine1.projection.repos[repo.repoId]!.metrics.chainIntegrity).toBe('gap_detected');
    await engine1.stop();

    // Downgrade saved snapshot on disk to a genuine signed legacy v1 format
    // (strip projectionSchemaVersion & repoChainStates and re-sign digest)
    const snapPath = path.join(dataDir, 'snapshots', 'latest.json');
    const rawSnap = JSON.parse(await fsp.readFile(snapPath, 'utf8')) as {
      schemaVersion: number;
      digest: string;
      lastSeq: number;
      lastHash: string;
      state: SerializedBridgeProjection;
    };
    expect(rawSnap.state.projectionSchemaVersion).toBe(PROJECTION_SCHEMA_VERSION);
    delete rawSnap.state.projectionSchemaVersion;
    delete rawSnap.state.repoChainStates;
    rawSnap.digest = hashObject({
      lastSeq: rawSnap.lastSeq,
      lastHash: rawSnap.lastHash,
      state: rawSnap.state
    });
    await fsp.writeFile(snapPath, JSON.stringify(rawSnap), 'utf8');

    // Restarting must auto-detect legacy v1 snapshot, replay journal, rewrite v2 snapshot, and heal on backfill
    const engine2 = new BridgeEngine({ dataDir });
    await engine2.start();
    expect(engine2.projection.repos[repo.repoId]!.metrics.chainIntegrity).toBe('gap_detected');

    const upgradedSnap = JSON.parse(await fsp.readFile(snapPath, 'utf8')) as {
      state: SerializedBridgeProjection;
    };
    expect(upgradedSnap.state.projectionSchemaVersion).toBe(PROJECTION_SCHEMA_VERSION);

    const healed = await engine2.ingestStreamEvents(ADMIN, repo.repoId, { events: [chain[2]!] });
    expect(healed.metrics.chainIntegrity).toBe('verified');
    expect(healed.metrics.chainDiscontinuities).toBe(0);
    const viewBeforeStop = engine2.getAggregatedView(ADMIN, { groupBy: 'tenant' });
    await engine2.stop();

    // Hot restart from v2 snapshot
    const engine3 = new BridgeEngine({ dataDir });
    await engine3.start();
    const viewFromV2Snap = engine3.getAggregatedView(ADMIN, { groupBy: 'tenant' });
    expect(engine3.projection.repos[repo.repoId]!.metrics.chainIntegrity).toBe('verified');
    expect(engine3.projection.repos[repo.repoId]!.metrics.chainDiscontinuities).toBe(0);
    expect(viewFromV2Snap.bridgeHash).toBe(viewBeforeStop.bridgeHash);
    await engine3.stop();

    // Cold full replay from journal without snapshots
    await fsp.rm(path.join(dataDir, 'snapshots'), { recursive: true, force: true });
    const engine4 = new BridgeEngine({ dataDir });
    await engine4.start();
    const viewFromColdReplay = engine4.getAggregatedView(ADMIN, { groupBy: 'tenant' });
    expect(engine4.projection.repos[repo.repoId]!.metrics.chainIntegrity).toBe('verified');
    expect(engine4.projection.repos[repo.repoId]!.metrics.chainDiscontinuities).toBe(0);
    expect(viewFromColdReplay.bridgeHash).toBe(viewBeforeStop.bridgeHash);
    await engine4.stop();
  });

  it('refuses to heal tampered hashes, forged prevHash links, invalid genesis, or equivocated seq forks', async () => {
    const dataDir = await makeTempDir();
    const engine = new BridgeEngine({ dataDir });
    await engine.start();

    const { tenant } = await engine.createTenant(ADMIN, { slug: 'adv-org', name: 'Adv Org' });
    const { group } = await engine.createGroup(ADMIN, tenant.tenantId, { slug: 'g1', name: 'G1' });

    // 1. Tampered hash on backfill latches hash_mismatch permanently
    const { repo: rTamper } = await engine.registerRepo(ADMIN, group.groupId, { slug: 'tamper', name: 'Tamper' });
    const cTamper = buildChainedSequence(['workspace.attached', 'whitepaper.synced', 'git.commit']);
    await engine.ingestStreamEvents(ADMIN, rTamper.repoId, { events: [cTamper[0]!, cTamper[2]!] });
    const tamperedMid: NumberOneStreamEvent = { ...cTamper[1]!, summary: 'TAMPERED' };
    const tamperRes = await engine.ingestStreamEvents(ADMIN, rTamper.repoId, { events: [tamperedMid] });
    expect(tamperRes.metrics.chainIntegrity).toBe('hash_mismatch');
    // Even sending a fresh valid event at seq 2 (different id) cannot clear hash_mismatch
    const retryValid = makeSignedEvent(2, cTamper[0]!.hash, { type: 'whitepaper.synced' });
    const afterRetry = await engine.ingestStreamEvents(ADMIN, rTamper.repoId, { events: [retryValid] });
    expect(afterRetry.metrics.chainIntegrity).toBe('hash_mismatch');

    // 2. Valid self-hash but broken prevHash link on backfill never heals
    const { repo: rBadLink } = await engine.registerRepo(ADMIN, group.groupId, { slug: 'badlink', name: 'BadLink' });
    const cBadLink = buildChainedSequence(['workspace.attached', 'whitepaper.synced', 'git.commit']);
    await engine.ingestStreamEvents(ADMIN, rBadLink.repoId, { events: [cBadLink[0]!, cBadLink[2]!] });
    const forgedPrev = makeSignedEvent(2, 'a'.repeat(64), { type: 'whitepaper.synced' });
    const badLinkRes = await engine.ingestStreamEvents(ADMIN, rBadLink.repoId, { events: [forgedPrev] });
    expect(badLinkRes.metrics.chainIntegrity).toBe('gap_detected');

    // 3. Valid self-hash matching prev, but broken forward link to seq 3 never heals
    const { repo: rBadFwd } = await engine.registerRepo(ADMIN, group.groupId, { slug: 'badfwd', name: 'BadFwd' });
    const cBadFwd = buildChainedSequence(['workspace.attached', 'whitepaper.synced', 'git.commit']);
    await engine.ingestStreamEvents(ADMIN, rBadFwd.repoId, { events: [cBadFwd[0]!, cBadFwd[2]!] });
    const altSeq2 = makeSignedEvent(2, cBadFwd[0]!.hash, {
      type: 'whitepaper.synced',
      summary: 'Different content -> different hash breaks link to seq 3'
    });
    const badFwdRes = await engine.ingestStreamEvents(ADMIN, rBadFwd.repoId, { events: [altSeq2] });
    expect(badFwdRes.metrics.chainIntegrity).toBe('gap_detected');

    // 4. Invalid genesis prevHash on seq 1 never heals
    const { repo: rBadGen } = await engine.registerRepo(ADMIN, group.groupId, { slug: 'badgen', name: 'BadGen' });
    const badGen = makeSignedEvent(1, 'b'.repeat(64), { type: 'workspace.attached' });
    const badGenRes = await engine.ingestStreamEvents(ADMIN, rBadGen.repoId, { events: [badGen] });
    expect(badGenRes.metrics.chainIntegrity).toBe('gap_detected');

    // 5. Equivocation / fork attack: conflicting seq 1 prevents healing even after true seq 2 arrives
    const { repo: rFork } = await engine.registerRepo(ADMIN, group.groupId, { slug: 'fork', name: 'Fork' });
    const cFork = buildChainedSequence(['workspace.attached', 'whitepaper.synced', 'git.commit']);
    await engine.ingestStreamEvents(ADMIN, rFork.repoId, { events: [cFork[0]!, cFork[2]!] });
    const forkSeq1 = makeSignedEvent(1, GENESIS_HASH, {
      type: 'workspace.attached',
      summary: 'Conflicting fork at seq 1'
    });
    await engine.ingestStreamEvents(ADMIN, rFork.repoId, { events: [forkSeq1] });
    const afterForkHealAttempt = await engine.ingestStreamEvents(ADMIN, rFork.repoId, { events: [cFork[1]!] });
    expect(afterForkHealAttempt.metrics.chainIntegrity).toBe('gap_detected');

    // 6. Equivocation against an already verified stream degrades it to gap_detected permanently
    const { repo: rVerifiedFork } = await engine.registerRepo(ADMIN, group.groupId, {
      slug: 'vfork',
      name: 'VerifiedFork'
    });
    const cVerified = buildChainedSequence(['workspace.attached', 'fs.created']);
    await engine.ingestStreamEvents(ADMIN, rVerifiedFork.repoId, { events: cVerified });
    expect(engine.projection.repos[rVerifiedFork.repoId]!.metrics.chainIntegrity).toBe('verified');
    const forkAttack = makeSignedEvent(1, GENESIS_HASH, {
      type: 'workspace.attached',
      summary: 'Post-verification fork attack'
    });
    const degraded = await engine.ingestStreamEvents(ADMIN, rVerifiedFork.repoId, { events: [forkAttack] });
    expect(degraded.metrics.chainIntegrity).toBe('gap_detected');

    await engine.stop();
  });
});
