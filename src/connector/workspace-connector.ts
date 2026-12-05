import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_ADAPTIVE_BATCH_BYTES,
  compressRequestBodyGzip,
  splitBatchesByByteBudget
} from '../core/compression.js';
import { redactObjectDeep, redactSecrets } from '../core/redactor.js';
import {
  AuthenticatedPrincipal,
  NumberOneStreamEvent,
  NumberOneStreamEventSchema
} from '../core/types.js';
import { computeNumberOneEventHash } from '../domain/commands.js';
import { BridgeEngine } from '../engine/bridge-engine.js';

const EVENT_FILENAME_RX = /^(\d+)-([^/]+)\.json$/;
const MAX_EVENT_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB per event file (compressed on wire)
const READ_CHUNK_BYTES = 64 * 1024;
const HTTP_TIMEOUT_MS = 15_000;

function parseEventSeq(filename: string): number | null {
  const m = EVENT_FILENAME_RX.exec(filename);
  if (!m?.[1]) return null;
  const seq = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}

function stripTrailingSlashes(input: string): string {
  let end = input.length;
  while (end > 0 && input.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === input.length ? input : input.slice(0, end);
}

function normalizeBridgeHttpBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid Bridge URL: ${redactSecrets(rawUrl)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported Bridge URL protocol "${parsed.protocol}"; expected http: or https:`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Bridge URL must not embed credentials; pass token via target.token');
  }
  return stripTrailingSlashes(`${parsed.origin}${parsed.pathname}`);
}

/**
 * Reads a bounded regular `.numberone/stream/events/*.json` file atomically without following
 * symlinks on POSIX (`O_NOFOLLOW`, CWE-59) and without a pre-open `stat()` TOCTOU race (CWE-367),
 * using chunked FileHandle reads capped at `MAX_EVENT_FILE_BYTES`.
 */
async function readBoundedRegularEventJson(eventsDir: string, filename: string): Promise<string> {
  const resolvedRoot = path.resolve(eventsDir);
  const fullPath = path.resolve(resolvedRoot, filename);
  if (path.dirname(fullPath) !== resolvedRoot) {
    throw new Error(`Refusing to read event path outside events directory: ${filename}`);
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(fullPath, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new Error(`Refusing to read symlinked event file: ${filename}`);
    }
    throw err;
  }
  try {
    const fst = await fh.stat();
    if (!fst.isFile()) {
      throw new Error(`Refusing to read non-regular event file: ${filename}`);
    }
    if (fst.size > MAX_EVENT_FILE_BYTES) {
      throw new Error(
        `Event file "${filename}" exceeds maximum allowed size (${fst.size} > ${MAX_EVENT_FILE_BYTES} bytes)`
      );
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, fst.size)));
    while (totalBytes < MAX_EVENT_FILE_BYTES) {
      const remaining = MAX_EVENT_FILE_BYTES - totalBytes;
      const toRead = Math.min(scratch.length, remaining);
      const { bytesRead } = await fh.read(scratch, 0, toRead, totalBytes);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
      totalBytes += bytesRead;
      if (totalBytes >= fst.size) break;
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  } finally {
    await fh.close();
  }
}

/**
 * Validates SHA-256 cryptographic event integrity and projects only strictly-typed,
 * secret-redacted NumberOneStreamEvent fields so arbitrary file data or leaked secrets
 * can never be transmitted over HTTP (CWE-200 / CWE-532).
 */
function verifyAndSanitizeEvent(rawText: string, filename: string): NumberOneStreamEvent {
  const parsed = NumberOneStreamEventSchema.parse(JSON.parse(rawText));
  const { hash, ...withoutHash } = parsed;
  const expectedHash = computeNumberOneEventHash(withoutHash);
  if (expectedHash !== hash) {
    throw new Error(
      `Event file "${filename}" failed SHA-256 integrity check (expected ${expectedHash.slice(0, 12)}, got ${hash.slice(0, 12)})`
    );
  }

  const cleanEvent: NumberOneStreamEvent = {
    schemaVersion: 1,
    id: String(parsed.id),
    seq: Number(parsed.seq),
    timestamp: String(parsed.timestamp),
    type: parsed.type,
    actor: {
      kind: parsed.actor.kind,
      id: redactSecrets(parsed.actor.id),
      ...(parsed.actor.name !== undefined ? { name: redactSecrets(parsed.actor.name) } : {})
    },
    harness: redactSecrets(parsed.harness),
    sessionId: redactSecrets(parsed.sessionId),
    ...(parsed.causationId !== undefined ? { causationId: String(parsed.causationId) } : {}),
    ...(parsed.correlationId !== undefined ? { correlationId: String(parsed.correlationId) } : {}),
    summary: redactSecrets(parsed.summary),
    tags: parsed.tags.map((t) => redactSecrets(t)),
    affectedPaths: parsed.affectedPaths.map((p) => redactSecrets(p)),
    payload: redactObjectDeep(parsed.payload),
    blobs: parsed.blobs.map((b) => ({
      key: String(b.key),
      sha256: String(b.sha256),
      uri: String(b.uri),
      sizeBytes: Number(b.sizeBytes),
      contentType: String(b.contentType)
    })),
    ...(parsed.storageManifest !== undefined
      ? {
          storageManifest: {
            local: true as const,
            fallbackBlobHashes: parsed.storageManifest.fallbackBlobHashes.map((h) => String(h)),
            remotes: redactObjectDeep(parsed.storageManifest.remotes)
          }
        }
      : {}),
    prevHash: String(parsed.prevHash),
    hash: String(parsed.hash)
  };

  return cleanEvent;
}

export interface WorkspaceConnectorTargetEngine {
  mode: 'engine';
  engine: BridgeEngine;
  actor: AuthenticatedPrincipal;
  repoId: string;
}

export interface WorkspaceConnectorTargetHttp {
  mode: 'http';
  bridgeUrl: string;
  repoId: string;
  token?: string;
  principalHeader?: string;
}

export type WorkspaceConnectorTarget =
  | WorkspaceConnectorTargetEngine
  | WorkspaceConnectorTargetHttp;

export interface WorkspaceConnectorOptions {
  workspaceDir: string;
  target: WorkspaceConnectorTarget;
  batchSize?: number;
  debounceMs?: number;
  pollIntervalMs?: number;
  onBatchShipped?: (info: {
    workspaceDir: string;
    repoId: string;
    acceptedCount: number;
    duplicateCount: number;
    lastShippedSeq: number;
  }) => void;
  onError?: (err: Error) => void;
}

/**
 * Non-blocking connector that watches a local `@shadow-software-platform/numberone` workspace's
 * `.numberone/stream/events/` directory and streams hash-verified, secret-redacted events into
 * Number One Bridge (either directly into an embedded `BridgeEngine` or over HTTP).
 */
export class NumberOneWorkspaceConnector {
  public readonly workspaceDir: string;
  public readonly eventsDir: string;
  private readonly target: WorkspaceConnectorTarget;
  private readonly batchSize: number;
  private readonly debounceMs: number;
  private readonly pollIntervalMs: number;
  private readonly onBatchShipped?: WorkspaceConnectorOptions['onBatchShipped'];
  private readonly onError?: WorkspaceConnectorOptions['onError'];

  private lastShippedSeq = 0;
  private watcher: fs.FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private syncing = false;
  private pendingRescan = false;
  private stopped = true;

  constructor(options: WorkspaceConnectorOptions) {
    this.workspaceDir = path.resolve(options.workspaceDir);
    this.eventsDir = path.join(this.workspaceDir, '.numberone', 'stream', 'events');
    this.target = options.target;
    this.batchSize = Math.max(1, Math.min(500, options.batchSize ?? 100));
    this.debounceMs = Math.max(25, options.debounceMs ?? 150);
    this.pollIntervalMs = Math.max(500, options.pollIntervalMs ?? 3000);
    this.onBatchShipped = options.onBatchShipped;
    this.onError = options.onError;
  }

  public getLastShippedSeq(): number {
    return this.lastShippedSeq;
  }

  /**
   * Performs one non-blocking incremental scan and ships all unseen `.numberone` events.
   */
  public async syncOnce(): Promise<{ acceptedCount: number; duplicateCount: number }> {
    if (this.syncing) {
      this.pendingRescan = true;
      return { acceptedCount: 0, duplicateCount: 0 };
    }

    this.syncing = true;
    let totalAccepted = 0;
    let totalDuplicate = 0;

    try {
      let entries: string[];
      try {
        entries = await fsp.readdir(this.eventsDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return { acceptedCount: 0, duplicateCount: 0 };
        }
        throw err;
      }

      const candidates: Array<{ seq: number; filename: string }> = [];
      for (const filename of entries) {
        if (filename.startsWith('.') || !filename.endsWith('.json')) continue;
        const seq = parseEventSeq(filename);
        if (seq !== null && seq > this.lastShippedSeq) {
          candidates.push({ seq, filename });
        }
      }
      candidates.sort((a, b) => a.seq - b.seq);

      for (let i = 0; i < candidates.length; i += this.batchSize) {
        const chunk = candidates.slice(i, i + this.batchSize);
        const events: NumberOneStreamEvent[] = [];
        let maxChunkSeq = this.lastShippedSeq;

        for (const item of chunk) {
          const raw = await readBoundedRegularEventJson(this.eventsDir, item.filename);
          const sanitized = verifyAndSanitizeEvent(raw, item.filename);
          events.push(sanitized);
          if (sanitized.seq > maxChunkSeq) maxChunkSeq = sanitized.seq;
        }

        if (events.length === 0) continue;

        const outcome = await this.shipBatch(events);
        totalAccepted += outcome.acceptedCount;
        totalDuplicate += outcome.duplicateCount;
        this.lastShippedSeq = maxChunkSeq;

        this.onBatchShipped?.({
          workspaceDir: this.workspaceDir,
          repoId: this.target.repoId,
          acceptedCount: outcome.acceptedCount,
          duplicateCount: outcome.duplicateCount,
          lastShippedSeq: this.lastShippedSeq
        });
      }

      return { acceptedCount: totalAccepted, duplicateCount: totalDuplicate };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.onError?.(error);
      throw error;
    } finally {
      this.syncing = false;
      if (this.pendingRescan && !this.stopped) {
        this.pendingRescan = false;
        this.scheduleSync();
      }
    }
  }

  public async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;

    await this.syncOnce().catch(() => {
      // Errors are forwarded to onError; keep watcher alive for future events
    });

    try {
      await fsp.access(this.eventsDir);
      this.watcher = fs.watch(this.eventsDir, () => {
        this.scheduleSync();
      });
      this.watcher.on('error', (err) => {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      });
    } catch {
      // Directory may not exist yet; poll timer will pick it up once attached
    }

    this.pollTimer = setInterval(() => {
      if (!this.stopped) {
        void this.syncOnce().catch(() => {
          // Handled by onError
        });
      }
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  public stop(): void {
    this.stopped = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  private scheduleSync(): void {
    if (this.stopped) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.stopped) {
        void this.syncOnce().catch(() => {
          // Handled via onError
        });
      }
    }, this.debounceMs);
  }

  private async shipBatch(
    events: NumberOneStreamEvent[]
  ): Promise<{ acceptedCount: number; duplicateCount: number }> {
    if (this.target.mode === 'engine') {
      const res = await this.target.engine.ingestStreamEvents(
        this.target.actor,
        this.target.repoId,
        { events }
      );
      return {
        acceptedCount: res.acceptedCount,
        duplicateCount: res.duplicateCount
      };
    }

    const base = normalizeBridgeHttpBaseUrl(this.target.bridgeUrl);
    const url = `${base}/api/v1/repos/${encodeURIComponent(this.target.repoId)}/streams/events`;
    const subBatches = splitBatchesByByteBudget(events, 500, DEFAULT_ADAPTIVE_BATCH_BYTES);
    let totalAccepted = 0;
    let totalDuplicate = 0;

    for (const subBatch of subBatches) {
      const serialized = JSON.stringify({ events: subBatch });
      const prepared = compressRequestBodyGzip(serialized);
      const baseHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        'Accept-Encoding': 'br, gzip, deflate'
      };
      if (this.target.token) {
        baseHeaders.Authorization = `Bearer ${this.target.token}`;
      } else if (this.target.principalHeader) {
        baseHeaders['X-Bridge-Principal'] = this.target.principalHeader;
      }

      const sendRequest = async (useCompression: boolean): Promise<Response> => {
        const headers = { ...baseHeaders };
        let payloadBody: string | Uint8Array = serialized;
        if (useCompression && prepared.compressed && Buffer.isBuffer(prepared.body)) {
          headers['Content-Encoding'] = 'gzip';
          payloadBody = new Uint8Array(prepared.body);
        }
        return fetch(url, {
          method: 'POST',
          headers,
          body: payloadBody,
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
        });
      };

      let response = await sendRequest(prepared.compressed);
      if (response.status === 415 && prepared.compressed) {
        await response.body?.cancel().catch(() => {});
        response = await sendRequest(false);
      }

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new Error(
          `Bridge HTTP ingest failed (${response.status}): ${redactSecrets(bodyText.slice(0, 300))}`
        );
      }

      const json = (await response.json()) as {
        acceptedCount?: number;
        duplicateCount?: number;
      };
      totalAccepted += json.acceptedCount ?? subBatch.length;
      totalDuplicate += json.duplicateCount ?? 0;
    }

    return {
      acceptedCount: totalAccepted,
      duplicateCount: totalDuplicate
    };
  }
}
