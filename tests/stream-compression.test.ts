import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { NumberOneWorkspaceConnector } from '../src/connector/workspace-connector.js';
import {
  compressPayload,
  negotiateEncoding,
  splitBatchesByByteBudget
} from '../src/core/compression.js';
import { computeNumberOneEventHash } from '../src/domain/commands.js';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import { BridgeHttpServer } from '../src/server/http-server.js';

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];
const activeRawServers: http.Server[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-comp-'));
  tempDirs.push(dir);
  return dir;
}

function rawHttpRequest(
  baseUrl: string,
  reqPath: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: Buffer | string;
  } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawBody: Buffer }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(`${baseUrl}${reqPath}`);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? 'GET',
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks)
          });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.end(options.body);
    } else {
      req.end();
    }
  });
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close();
  }
  while (activeRawServers.length > 0) {
    const srv = activeRawServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('stream compression primitives', () => {
  it('negotiates encodings deterministically honoring quality weights and exclusions', () => {
    expect(negotiateEncoding('gzip, deflate, br')).toBe('br');
    expect(negotiateEncoding('gzip;q=0.9, br;q=0.5')).toBe('gzip');
    expect(negotiateEncoding('br;q=0, gzip;q=1, deflate;q=0.5')).toBe('gzip');
    expect(negotiateEncoding('br;q=0, gzip;q=0, deflate;q=0')).toBe('identity');
    expect(negotiateEncoding('identity')).toBe('identity');
    expect(negotiateEncoding(undefined)).toBe('identity');
    expect(negotiateEncoding('*')).toBe('br');
    expect(negotiateEncoding('gzip, deflate', ['gzip', 'deflate'])).toBe('gzip');
    expect(negotiateEncoding('a'.repeat(2000))).toBe('identity');
  });

  it('skips compression below threshold or when compression does not reduce size', async () => {
    const tiny = await compressPayload('{"ok":true}', 'gzip', 512);
    expect(tiny.encoding).toBe('identity');
    expect(tiny.body.toString('utf8')).toBe('{"ok":true}');

    const repetitive = JSON.stringify({ data: 'numberone-stream-compression-'.repeat(200) });
    const gz = await compressPayload(repetitive, 'gzip', 512);
    expect(gz.encoding).toBe('gzip');
    expect(gz.body.length).toBeLessThan(Buffer.byteLength(repetitive) * 0.1);
    expect(zlib.gunzipSync(gz.body).toString('utf8')).toBe(repetitive);

    const br = await compressPayload(repetitive, 'br', 512);
    expect(br.encoding).toBe('br');
    expect(br.body.length).toBeLessThan(gz.body.length);
    expect(zlib.brotliDecompressSync(br.body).toString('utf8')).toBe(repetitive);
  });

  it('adaptively splits event batches by byte budget while preserving oversized single events', () => {
    const smallItems = Array.from({ length: 10 }, (_, idx) => ({
      id: `ev-${idx}`,
      data: 'x'.repeat(2500)
    }));
    const batches = splitBatchesByByteBudget(smallItems, 50, 6000);
    expect(batches.length).toBeGreaterThan(3);
    expect(batches.flat().length).toBe(10);

    const mixedItems = [
      { id: 'small-1', data: 'a'.repeat(100) },
      { id: 'huge-single', data: 'b'.repeat(25_000) },
      { id: 'small-2', data: 'c'.repeat(100) }
    ];
    const mixedBatches = splitBatchesByByteBudget(mixedItems, 50, 4096);
    expect(mixedBatches.map((b) => b.map((x) => x.id))).toEqual([
      ['small-1'],
      ['huge-single'],
      ['small-2']
    ]);
  });
});

describe('Bridge HTTP & SSE end-to-end stream compression and zip-bomb defenses', () => {
  async function startTestBridge(opts?: {
    maxBodyBytes?: number;
    maxDecompressedBodyBytes?: number;
  }) {
    const dataDir = await makeTempDir();
    const engine = new BridgeEngine({ dataDir });
    const server = new BridgeHttpServer({
      engine,
      port: 0,
      serveUi: false,
      auth: { adminToken: 'test-admin-token', allowDevHeaderAuth: false, localAuth: false },
      ...opts
    });
    activeServers.push(server);
    const addr = await server.listen();

    const adminHeaders = {
      Authorization: 'Bearer test-admin-token',
      'Content-Type': 'application/json'
    };

    const tenantRes = await fetch(`${addr.url}/api/v1/tenants`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ slug: 'comp-tenant', name: 'Compression Tenant', ownerId: 'user:alice' })
    });
    const { tenant } = (await tenantRes.json()) as { tenant: { tenantId: string } };

    const groupRes = await fetch(`${addr.url}/api/v1/tenants/${tenant.tenantId}/groups`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ slug: 'core', name: 'Core', ownerId: 'user:alice' })
    });
    const { group } = (await groupRes.json()) as { group: { groupId: string } };

    const repoRes = await fetch(`${addr.url}/api/v1/groups/${group.groupId}/repos`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ slug: 'big-stream', name: 'Big Stream', ownerId: 'user:alice' })
    });
    const { repo } = (await repoRes.json()) as { repo: { repoId: string } };

    return { addr, engine, server, tenantId: tenant.tenantId, groupId: group.groupId, repoId: repo.repoId };
  }

  it('ingests >6 MiB raw payloads compressed with gzip/br/deflate and serves compressed + compact REST views', async () => {
    const { addr, repoId } = await startTestBridge();

    // Verify compression capability advertisement
    const healthRes = await fetch(`${addr.url}/api/v1/health/ready`);
    const health = (await healthRes.json()) as {
      capabilities: { compression: boolean; compactViews: boolean };
      compression: { maxWireBodyBytes: number; maxDecompressedBodyBytes: number };
    };
    expect(health.capabilities.compression).toBe(true);
    expect(health.capabilities.compactViews).toBe(true);
    expect(health.compression.maxWireBodyBytes).toBeGreaterThanOrEqual(16 * 1024 * 1024);
    expect(health.compression.maxDecompressedBodyBytes).toBeGreaterThanOrEqual(32 * 1024 * 1024);

    // 1. Construct a >6.2 MiB raw ingestion batch (well above old 2 MiB & 5 MiB limits)
    const bigPayloadText = 'compressed-event-block-'.repeat(4000); // ~92 KB each
    const bigBatch = Array.from({ length: 70 }, (_, idx) => ({
      sourceEventId: `gz-ev-${idx + 1}`,
      type: 'chat.turn',
      summary: `Compressed event #${idx + 1}`,
      harness: 'antigravity',
      sessionId: 'sess-comp',
      payload: { content: bigPayloadText, index: idx + 1 }
    }));
    const rawJson = JSON.stringify({ events: bigBatch });
    expect(Buffer.byteLength(rawJson, 'utf8')).toBeGreaterThan(6_000_000);

    const gzBody = zlib.gzipSync(Buffer.from(rawJson, 'utf8'));
    expect(gzBody.length).toBeLessThan(200_000);

    const gzIngest = await rawHttpRequest(addr.url, `/api/v1/repos/${repoId}/streams/events`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Accept-Encoding': 'gzip'
      },
      body: gzBody
    });
    expect(gzIngest.status).toBe(202);
    const gzReplyBuf =
      gzIngest.headers['content-encoding'] === 'gzip'
        ? zlib.gunzipSync(gzIngest.rawBody)
        : gzIngest.rawBody;
    const gzReply = JSON.parse(gzReplyBuf.toString('utf8')) as { acceptedCount: number };
    expect(gzReply.acceptedCount).toBe(70);

    // 2. Verify Brotli & Deflate request ingestion
    const brBody = zlib.brotliCompressSync(
      Buffer.from(
        JSON.stringify({
          events: [{ sourceEventId: 'br-ev-1', type: 'lesson.captured', summary: 'Brotli event' }]
        })
      )
    );
    const brIngest = await rawHttpRequest(addr.url, `/api/v1/repos/${repoId}/streams/events`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
        'Content-Encoding': 'br'
      },
      body: brBody
    });
    expect(brIngest.status).toBe(202);

    const deflateBody = zlib.deflateSync(
      Buffer.from(
        JSON.stringify({
          events: [{ sourceEventId: 'def-ev-1', type: 'decision.recorded', summary: 'Deflate event' }]
        })
      )
    );
    const defIngest = await rawHttpRequest(addr.url, `/api/v1/repos/${repoId}/streams/events`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
        'Content-Encoding': 'deflate'
      },
      body: deflateBody
    });
    expect(defIngest.status).toBe(202);

    // 3. Verify response compression on GET /api/v1/aggregations?groupBy=tenant (br, gzip, identity)
    const rawAgg = await rawHttpRequest(addr.url, '/api/v1/aggregations?groupBy=tenant', {
      headers: { Authorization: 'Bearer test-admin-token', 'Accept-Encoding': 'identity' }
    });
    expect(rawAgg.status).toBe(200);
    expect(rawAgg.headers['content-encoding']).toBeUndefined();
    expect(String(rawAgg.headers.vary ?? '').toLowerCase()).toContain('accept-encoding');

    const gzAgg = await rawHttpRequest(addr.url, '/api/v1/aggregations?groupBy=tenant', {
      headers: { Authorization: 'Bearer test-admin-token', 'Accept-Encoding': 'gzip' }
    });
    expect(gzAgg.status).toBe(200);
    expect(gzAgg.headers['content-encoding']).toBe('gzip');
    expect(gzAgg.rawBody.length).toBeLessThan(rawAgg.rawBody.length);
    const gzAggJson = JSON.parse(zlib.gunzipSync(gzAgg.rawBody).toString('utf8')) as {
      buckets: Array<{ streams: Array<{ repoId: string; recentEvents: unknown[]; metrics: { totalEvents: number } }> }>;
    };
    expect(gzAggJson.buckets[0]?.streams[0]?.metrics.totalEvents).toBe(72);
    expect(gzAggJson.buckets[0]?.streams[0]?.recentEvents.length).toBeGreaterThan(0);

    const brAgg = await rawHttpRequest(addr.url, '/api/v1/aggregations?groupBy=tenant', {
      headers: { Authorization: 'Bearer test-admin-token', 'Accept-Encoding': 'br, gzip' }
    });
    expect(brAgg.status).toBe(200);
    expect(brAgg.headers['content-encoding']).toBe('br');
    expect(brAgg.rawBody.length).toBeLessThan(rawAgg.rawBody.length);
    const brAggJson = JSON.parse(zlib.brotliDecompressSync(brAgg.rawBody).toString('utf8')) as {
      buckets: Array<{ streams: Array<{ repoId: string }> }>;
    };
    expect(brAggJson.buckets[0]?.streams[0]?.repoId).toBe(repoId);

    // 4. Verify compact view shrinks payload while preserving topology & metrics
    const compactAgg = await rawHttpRequest(
      addr.url,
      '/api/v1/aggregations?groupBy=tenant&compact=true',
      {
        headers: { Authorization: 'Bearer test-admin-token', 'Accept-Encoding': 'identity' }
      }
    );
    expect(compactAgg.status).toBe(200);
    expect(compactAgg.rawBody.length).toBeLessThan(rawAgg.rawBody.length);
    const compactJson = JSON.parse(compactAgg.rawBody.toString('utf8')) as {
      buckets: Array<{
        streams: Array<{
          repoId: string;
          recentEvents: unknown[];
          agents: unknown[];
          taskStreams: unknown[];
          metrics: { totalEvents: number };
        }>;
      }>;
    };
    const compactStream = compactJson.buckets[0]?.streams[0];
    expect(compactStream?.repoId).toBe(repoId);
    expect(compactStream?.metrics.totalEvents).toBe(72);
    expect(compactStream?.recentEvents).toEqual([]);
    expect(compactStream?.agents).toEqual([]);
    expect(compactStream?.taskStreams).toEqual([]);
  });

  it('rejects zip-bombs (413), unsupported/stacked encodings (415), and corrupt gzip payloads (400)', async () => {
    const { addr, repoId } = await startTestBridge({
      maxBodyBytes: 8 * 1024,
      maxDecompressedBodyBytes: 32 * 1024
    });

    // Zip-bomb: 512 KB of repeated zeros compresses to <1 KB on wire but exceeds 32 KB decompressed cap
    const bombPayload = JSON.stringify({
      events: [{ sourceEventId: 'bomb-1', type: 'chat.turn', summary: 'bomb', payload: { data: 'A'.repeat(512 * 1024) } }]
    });
    const bombGzip = zlib.gzipSync(Buffer.from(bombPayload, 'utf8'));
    expect(bombGzip.length).toBeLessThan(4 * 1024);

    const bombRes = await rawHttpRequest(addr.url, `/api/v1/repos/${repoId}/streams/events`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip'
      },
      body: bombGzip
    });
    expect(bombRes.status).toBe(413);
    const bombErr = JSON.parse(bombRes.rawBody.toString('utf8')) as { error: { code: string } };
    expect(bombErr.error.code).toBe('PAYLOAD_TOO_LARGE');

    // Stacked encoding -> 415
    const stackedRes = await rawHttpRequest(addr.url, `/api/v1/repos/${repoId}/streams/events`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip, gzip'
      },
      body: bombGzip
    });
    expect(stackedRes.status).toBe(415);

    // Unsupported encoding -> 415
    const unknownRes = await rawHttpRequest(addr.url, `/api/v1/repos/${repoId}/streams/events`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
        'Content-Encoding': 'zstd'
      },
      body: Buffer.from('not-zstd')
    });
    expect(unknownRes.status).toBe(415);

    // Corrupt gzip -> 400 INVALID_COMPRESSED_BODY
    const corruptRes = await rawHttpRequest(addr.url, `/api/v1/repos/${repoId}/streams/events`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip'
      },
      body: Buffer.from('definitely-not-valid-gzip-bytes')
    });
    expect(corruptRes.status).toBe(400);
    const corruptErr = JSON.parse(corruptRes.rawBody.toString('utf8')) as { error: { code: string } };
    expect(corruptErr.error.code).toBe('INVALID_COMPRESSED_BODY');
  });

  it('streams compressed SSE frames with Z_SYNC_FLUSH for immediate snapshot and live stream.growth delivery', async () => {
    const { addr, repoId } = await startTestBridge();

    const parsedUrl = new URL(`${addr.url}/api/v1/sse?groupBy=tenant&compact=true`);
    const receivedFrames: Array<{ event: string; data: Record<string, unknown> }> = [];
    let responseHeaders: http.IncomingHttpHeaders = {};
    const closeHandles: Array<() => void> = [];

    const frameWaiters: Array<() => void> = [];
    const waitForEvent = async (eventName: string, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = receivedFrames.find((f) => f.event === eventName);
        if (hit) return hit;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 40);
          frameWaiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      throw new Error(`Timed out waiting for compressed SSE event "${eventName}"`);
    };

    try {
      await new Promise<void>((resolve, reject) => {
        const sseReq = http.request(
          {
            hostname: parsedUrl.hostname,
            port: Number(parsedUrl.port),
            path: `${parsedUrl.pathname}${parsedUrl.search}`,
            method: 'GET',
            headers: {
              Authorization: 'Bearer test-admin-token',
              Accept: 'text/event-stream',
              'Accept-Encoding': 'gzip'
            }
          },
          (res) => {
            responseHeaders = res.headers;
            if (res.statusCode !== 200) {
              reject(new Error(`Unexpected SSE HTTP ${res.statusCode}`));
              return;
            }
            const gunzip = zlib.createGunzip();
            closeHandles.push(() => gunzip.destroy());
            let buf = '';
            let currentEvent = 'message';
            let dataLines: string[] = [];

            gunzip.on('data', (chunk: Buffer) => {
              buf += chunk.toString('utf8');
              let nl: number;
              while ((nl = buf.indexOf('\n')) !== -1) {
                const line = buf.slice(0, nl).replace(/\r$/, '');
                buf = buf.slice(nl + 1);
                if (line === '') {
                  if (dataLines.length > 0) {
                    const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
                    receivedFrames.push({ event: currentEvent, data: parsed });
                    while (frameWaiters.length > 0) frameWaiters.shift()!();
                  }
                  currentEvent = 'message';
                  dataLines = [];
                } else if (line.startsWith('event:')) {
                  currentEvent = line.slice(6).trim();
                } else if (line.startsWith('data:')) {
                  dataLines.push(line.slice(5).trimStart());
                }
              }
            });
            res.pipe(gunzip);
            resolve();
          }
        );
        closeHandles.push(() => sseReq.destroy());
        sseReq.on('error', reject);
        sseReq.end();
      });

      expect(responseHeaders['content-encoding']).toBe('gzip');
      expect(String(responseHeaders.vary ?? '').toLowerCase()).toContain('accept-encoding');

      const snap = await waitForEvent('snapshot');
      expect(typeof snap.data.bridgeSeq).toBe('number');

      // Ingest a live event and assert compressed stream.growth arrives immediately via Z_SYNC_FLUSH
      const liveIngest = await fetch(`${addr.url}/api/v1/repos/${repoId}/streams/events`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-admin-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          events: [{ sourceEventId: 'live-gz-sse-1', type: 'sync.pushed', summary: 'Live SSE compressed frame' }]
        })
      });
      expect(liveIngest.status).toBe(202);

      const growth = await waitForEvent('stream.growth');
      const se = growth.data.streamEvent as { sourceEventId?: string };
      expect(se.sourceEventId).toBe('live-gz-sse-1');
    } finally {
      for (const close of closeHandles) close();
    }
  });

  it('NumberOneWorkspaceConnector ships gzip-compressed batches and falls back cleanly on HTTP 415', async () => {
    const wsDir = await makeTempDir();
    const eventsDir = path.join(wsDir, '.numberone', 'stream', 'events');
    await fsp.mkdir(eventsDir, { recursive: true });

    const evBase = {
      schemaVersion: 1 as const,
      id: '01JTESTEVENT00000000000001',
      seq: 1,
      timestamp: new Date().toISOString(),
      prevHash: '0'.repeat(64),
      type: 'chat.turn' as const,
      actor: { kind: 'ai-agent' as const, id: 'antigravity', name: 'Antigravity' },
      harness: 'antigravity',
      sessionId: 'sess-conn',
      summary: 'Large local event for gzip shipping',
      tags: ['compression-test'],
      affectedPaths: ['src/core/compression.ts'],
      payload: { content: 'workspace-connector-gzip-'.repeat(200) },
      blobs: []
    };
    const ev = { ...evBase, hash: computeNumberOneEventHash(evBase) };
    await fsp.writeFile(path.join(eventsDir, '000001-01JTESTEVENT00000000000001.json'), JSON.stringify(ev));

    // Mock legacy server that rejects gzip with 415 on first request, then accepts uncompressed retry
    const seenEncodings: Array<string | undefined> = [];
    const mockServer = http.createServer((req, res) => {
      seenEncodings.push(req.headers['content-encoding']);
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.headers['content-encoding'] === 'gzip') {
          res.statusCode = 415;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Legacy server' } }));
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { events: unknown[] };
        res.statusCode = 202;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ acceptedCount: parsed.events.length, duplicateCount: 0 }));
      });
    });
    activeRawServers.push(mockServer);
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const address = mockServer.address() as { port: number };

    const connector = new NumberOneWorkspaceConnector({
      workspaceDir: wsDir,
      target: {
        mode: 'http',
        bridgeUrl: `http://127.0.0.1:${address.port}`,
        repoId: 'repo_test',
        token: 'tok_test'
      }
    });

    const outcome = await connector.syncOnce();
    expect(outcome.acceptedCount).toBe(1);
    expect(seenEncodings).toEqual(['gzip', undefined]);
  });
});
