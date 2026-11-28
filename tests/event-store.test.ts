import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AsyncEventStore } from '../src/store/async-event-store.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-store-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('AsyncEventStore (non-blocking hash-chained NDJSON journal)', () => {
  it('linearizes 60 concurrent non-blocking appends with intact SHA-256 chain', async () => {
    const dataDir = await makeTempDir();
    const store = new AsyncEventStore({ dataDir, maxEventsPerSegment: 100 });
    await store.open();

    const appended = await Promise.all(
      Array.from({ length: 60 }, (_, idx) =>
        store.append({
          type: 'tenant.updated',
          actorId: 'system:admin',
          tenantId: 'ten_1',
          payload: { index: idx, note: `concurrent-${idx}` }
        })
      )
    );

    const seqs = appended.map((e) => e.globalSeq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));

    const integrity = await store.verifyIntegrity();
    expect(integrity.valid).toBe(true);
    expect(integrity.totalEvents).toBe(60);
    expect(integrity.headSeq).toBe(60);
    expect(integrity.errors).toEqual([]);
  });

  it('rotates segments cleanly and streams events across segments with O(1) memory', async () => {
    const dataDir = await makeTempDir();
    const store = new AsyncEventStore({
      dataDir,
      maxEventsPerSegment: 100,
      ringBufferCapacity: 100
    });
    await store.open();

    const batch = Array.from({ length: 135 }, (_, idx) => ({
      type: 'principal.registered' as const,
      actorId: 'system:admin',
      payload: { principalId: `user:u${idx}`, displayName: `User ${idx}`, kind: 'human' }
    }));
    await store.appendBatch(batch);

    const head = store.getHead();
    expect(head.lastSeq).toBe(135);
    expect(head.activeSegment).toBe(2);

    // Reopen fresh instance to force full disk streaming replay across both segments
    const reopened = new AsyncEventStore({ dataDir, maxEventsPerSegment: 100 });
    await reopened.open();
    const all: number[] = [];
    for await (const ev of reopened.streamEvents(1)) {
      all.push(ev.globalSeq);
    }
    expect(all.length).toBe(135);
    expect(all[0]).toBe(1);
    expect(all[134]).toBe(135);

    const report = await reopened.verifyIntegrity();
    expect(report.valid).toBe(true);
    expect(report.segmentsChecked).toBe(2);
  });

  it('redacts secrets before persisting to disk', async () => {
    const dataDir = await makeTempDir();
    const store = new AsyncEventStore({ dataDir });
    await store.open();

    const ev = await store.append({
      type: 'repo.updated',
      actorId: 'user:raul',
      repoId: 'rep_1',
      payload: {
        note: 'leaked github token ghp_1234567890ABCDEFGHIJKLMNOPQRSTUV and bridge token n1b_abcdefghijklmnopqrstuvwxyz123456',
        dbUrl: 'postgresql://admin:SuperSecretPass99@db.internal:5432/prod'
      }
    });

    expect(String(ev.payload.note)).toContain('[REDACTED:GITHUB_TOKEN]');
    expect(String(ev.payload.note)).toContain('[REDACTED:BRIDGE_TOKEN]');
    expect(String(ev.payload.dbUrl)).toContain('[REDACTED:URI_PASSWORD]');

    const diskContent = await fsp.readFile(path.join(store.journalDir, '000001.ndjson'), 'utf8');
    expect(diskContent).not.toContain('ghp_1234567890');
    expect(diskContent).not.toContain('SuperSecretPass99');
  });

  it('detects tampering on disk and fails closed on reopen', async () => {
    const dataDir = await makeTempDir();
    const store = new AsyncEventStore({ dataDir });
    await store.open();

    await store.append({
      type: 'tenant.created',
      actorId: 'user:raul',
      tenantId: 'ten_1',
      payload: { tenantId: 'ten_1', slug: 'alpha', name: 'Alpha' }
    });
    await store.append({
      type: 'tenant.updated',
      actorId: 'user:raul',
      tenantId: 'ten_1',
      payload: { tenantId: 'ten_1', name: 'Alpha Updated' }
    });

    const segPath = path.join(store.journalDir, '000001.ndjson');
    const raw = await fsp.readFile(segPath, 'utf8');
    const tampered = raw.replace('Alpha Updated', 'Alpha Tampered');
    await fsp.writeFile(segPath, tampered, 'utf8');

    const report = await store.verifyIntegrity();
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.includes('Tampered event'))).toBe(true);

    const freshStore = new AsyncEventStore({ dataDir });
    await expect(freshStore.open()).rejects.toThrow(/integrity violation/i);
  });
});
