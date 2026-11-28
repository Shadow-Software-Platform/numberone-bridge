import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GENESIS_HASH } from '../src/core/hash.js';
import { AuthenticatedPrincipal, NumberOneStreamEvent } from '../src/core/types.js';
import { generateUlid } from '../src/core/ulid.js';
import { computeNumberOneEventHash } from '../src/domain/commands.js';
import { BridgeEngine } from '../src/engine/bridge-engine.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-agg-'));
  tempDirs.push(dir);
  return dir;
}

const ADMIN: AuthenticatedPrincipal = {
  principalId: 'system:admin',
  displayName: 'Admin',
  isSystemAdmin: true,
  authMethod: 'admin_token'
};

function makeSignedN1Event(
  seq: number,
  prevHash: string,
  overrides: Partial<Omit<NumberOneStreamEvent, 'hash'>> = {}
): NumberOneStreamEvent {
  const base: Omit<NumberOneStreamEvent, 'hash'> = {
    schemaVersion: 1,
    id: generateUlid(),
    seq,
    timestamp: new Date().toISOString(),
    type: 'fs.modified',
    actor: { kind: 'ai-agent', id: 'claude-code', name: 'Claude Code' },
    harness: 'claude-code',
    sessionId: 'sess-alpha-1',
    summary: `Event #${seq}`,
    tags: ['test'],
    affectedPaths: ['src/index.ts'],
    payload: { seq, diff: '+ line' },
    blobs: [],
    prevHash,
    ...overrides
  };
  return {
    ...base,
    hash: computeNumberOneEventHash(base)
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('Stream Aggregation (Tenant / Group / Owner), Growth Telemetry & Deterministic Replay', () => {
  it('groups streams dynamically by Tenant, Group, and Owner with verified hash chains and idempotent ingestion', async () => {
    const dataDir = await makeTempDir();
    const engine = new BridgeEngine({ dataDir });
    await engine.start();

    const { tenant: t1 } = await engine.createTenant(ADMIN, {
      slug: 'alpha-org',
      name: 'Alpha Org',
      ownerId: 'user:raul'
    });
    const { tenant: t2 } = await engine.createTenant(ADMIN, {
      slug: 'beta-org',
      name: 'Beta Org',
      ownerId: 'user:elena'
    });

    const { group: g1 } = await engine.createGroup(ADMIN, t1.tenantId, {
      slug: 'core',
      name: 'Core',
      ownerId: 'user:raul'
    });
    const { group: g2 } = await engine.createGroup(ADMIN, t2.tenantId, {
      slug: 'labs',
      name: 'Labs',
      ownerId: 'user:elena'
    });

    const { repo: r1 } = await engine.registerRepo(ADMIN, g1.groupId, {
      slug: 'n1-core',
      name: 'n1-core',
      ownerId: 'user:maya'
    });
    const { repo: r2 } = await engine.registerRepo(ADMIN, g2.groupId, {
      slug: 'n1-labs',
      name: 'n1-labs',
      ownerId: 'user:maya'
    });
    const { repo: r3 } = await engine.registerRepo(ADMIN, g1.groupId, {
      slug: 'n1-docs',
      name: 'n1-docs',
      ownerId: 'user:raul'
    });

    // Build genuine hash-chained Number One events for r1
    const e1 = makeSignedN1Event(1, GENESIS_HASH, {
      type: 'lesson.captured',
      summary: 'Always use async fs/promises',
      blobs: [
        {
          key: 'diff',
          sha256: 'a'.repeat(64),
          uri: `n1://fallback/${'a'.repeat(64)}`,
          sizeBytes: 2048,
          contentType: 'text/plain'
        }
      ]
    });
    const e2 = makeSignedN1Event(2, e1.hash, {
      type: 'officer.kpi.measured',
      harness: 'mcp',
      actor: { kind: 'officer', id: 'security' },
      summary: 'Security KPI measured',
      payload: { officer: 'security', score: 94.5 }
    });
    const e3 = makeSignedN1Event(3, e2.hash, {
      type: 'issue.opened',
      harness: 'github',
      summary: 'Open issue #1',
      payload: { issueId: 'iss-101' }
    });
    const e4 = makeSignedN1Event(4, e3.hash, {
      type: 'issue.resolved',
      harness: 'github',
      summary: 'Resolved issue #1',
      payload: { issueId: 'iss-101' }
    });

    const res1 = await engine.ingestStreamEvents(ADMIN, r1.repoId, { events: [e1, e2, e3, e4] });
    expect(res1.acceptedCount).toBe(4);
    expect(res1.duplicateCount).toBe(0);
    expect(res1.metrics.chainIntegrity).toBe('verified');
    expect(res1.metrics.lessonsCount).toBe(1);
    expect(res1.metrics.officerKpis.security).toBe(94.5);
    expect(res1.metrics.openIssuesCount).toBe(0);
    expect(res1.metrics.totalBlobBytes).toBe(2048);

    // Re-ingesting e1 & e2 must be completely idempotent
    const dupRes = await engine.ingestStreamEvents(ADMIN, r1.repoId, { events: [e1, e2] });
    expect(dupRes.acceptedCount).toBe(0);
    expect(dupRes.duplicateCount).toBe(2);
    expect(dupRes.metrics.totalEvents).toBe(4);

    // Ingest into r2 (same owner user:maya across second tenant!) and r3 (owner user:raul)
    await engine.ingestStreamEvents(ADMIN, r2.repoId, {
      type: 'directive.issued',
      harness: 'antigravity',
      summary: 'L2 directive on labs'
    });
    await engine.ingestStreamEvents(ADMIN, r3.repoId, {
      type: 'exec.crashed',
      harness: 'cli',
      summary: 'Runner exited 137'
    });

    // 1. Group by Tenant
    const byTenant = engine.getAggregatedView(ADMIN, { groupBy: 'tenant' });
    expect(byTenant.totals.tenantCount).toBe(2);
    expect(byTenant.totals.groupCount).toBe(2);
    expect(byTenant.totals.ownerCount).toBe(2);
    expect(byTenant.totals.totalEvents).toBe(6);
    expect(byTenant.buckets.length).toBe(2);

    // 2. Group by Group
    const byGroup = engine.getAggregatedView(ADMIN, { groupBy: 'group' });
    expect(byGroup.buckets.length).toBe(2);
    const coreBucket = byGroup.buckets.find((b) => b.groupId === g1.groupId)!;
    expect(coreBucket.rollup.streamCount).toBe(2);
    expect(coreBucket.rollup.totalEvents).toBe(5);

    // 3. Group by Owner (user:maya aggregates r1 from Alpha Org AND r2 from Beta Org!)
    const byOwner = engine.getAggregatedView(ADMIN, { groupBy: 'owner' });
    expect(byOwner.buckets.length).toBe(2);
    const mayaBucket = byOwner.buckets.find((b) => b.ownerId === 'user:maya')!;
    expect(mayaBucket.rollup.streamCount).toBe(2);
    expect(mayaBucket.rollup.totalEvents).toBe(5);
    expect(mayaBucket.rollup.lessonsCount).toBe(1);
    expect(mayaBucket.rollup.directivesCount).toBe(1);

    await engine.stop();

    // Cold full replay from journal (after removing snapshot) yields identical projections
    await fsp.rm(path.join(dataDir, 'snapshots'), { recursive: true, force: true });
    const replayed = new BridgeEngine({ dataDir });
    await replayed.start();

    const replayedByOwner = replayed.getAggregatedView(ADMIN, { groupBy: 'owner' });
    const replayedMaya = replayedByOwner.buckets.find((b) => b.ownerId === 'user:maya')!;
    expect(replayedMaya.rollup.totalEvents).toBe(5);
    expect(replayedMaya.rollup.totalBytes).toBe(mayaBucket.rollup.totalBytes);
    expect(replayedByOwner.bridgeHash).toBe(byOwner.bridgeHash);

    await replayed.stop();
  });

  it('flags hash_mismatch when an upstream Number One event fails SHA-256 verification', async () => {
    const dataDir = await makeTempDir();
    const engine = new BridgeEngine({ dataDir });
    await engine.start();

    const { tenant } = await engine.createTenant(ADMIN, { slug: 'sec', name: 'Sec' });
    const { group } = await engine.createGroup(ADMIN, tenant.tenantId, { slug: 'g1', name: 'G1' });
    const { repo } = await engine.registerRepo(ADMIN, group.groupId, { slug: 'r1', name: 'R1' });

    const valid = makeSignedN1Event(1, GENESIS_HASH);
    const forged: NumberOneStreamEvent = { ...valid, summary: 'TAMPERED SUMMARY' };

    const res = await engine.ingestStreamEvents(ADMIN, repo.repoId, forged);
    expect(res.acceptedCount).toBe(1);
    expect(res.metrics.chainIntegrity).toBe('hash_mismatch');
    expect(res.metrics.chainDiscontinuities).toBe(1);

    await engine.stop();
  });
});
