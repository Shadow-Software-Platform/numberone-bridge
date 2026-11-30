import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { AsyncWriteQueue } from '../core/async-queue.js';
import { GENESIS_HASH, hashObject } from '../core/hash.js';
import { redactObjectDeep } from '../core/redactor.js';
import {
  AppendBridgeEventInput,
  BridgeEvent,
  BridgeEventSchema,
  JournalHead,
  JournalIntegrityReport
} from '../core/types.js';
import { generateUlid } from '../core/ulid.js';

export interface AsyncEventStoreOptions {
  dataDir: string;
  maxEventsPerSegment?: number;
  ringBufferCapacity?: number;
}

const SEGMENT_FILENAME_RX = /^(\d{6})\.ndjson$/;

function formatSegmentFilename(segmentNumber: number): string {
  return `${String(segmentNumber).padStart(6, '0')}.ndjson`;
}

function parseSegmentNumber(filename: string): number | null {
  const m = SEGMENT_FILENAME_RX.exec(filename);
  if (!m?.[1]) return null;
  const num = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function normalizeIsoTimestamp(raw?: string): string {
  if (!raw) return new Date().toISOString();
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
}

export function computeBridgeEventHash(event: Omit<BridgeEvent, 'hash'>): string {
  return hashObject({
    schemaVersion: event.schemaVersion,
    id: event.id,
    globalSeq: event.globalSeq,
    timestamp: event.timestamp,
    type: event.type,
    actorId: event.actorId,
    tenantId: event.tenantId ?? null,
    groupId: event.groupId ?? null,
    repoId: event.repoId ?? null,
    ownerId: event.ownerId ?? null,
    correlationId: event.correlationId ?? null,
    causationId: event.causationId ?? null,
    payload: event.payload,
    prevHash: event.prevHash
  });
}

async function atomicWriteJsonAsync(filePath: string, data: unknown, mode = 0o600): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${generateUlid()}.tmp`;
  const serialized = JSON.stringify(data, null, 2) + '\n';
  await fsp.writeFile(tmpPath, serialized, { encoding: 'utf8', mode });
  await fsp.rename(tmpPath, filePath);
}

async function readJsonAsync<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * 100% Non-blocking, append-only, SHA-256 hash-chained segmented NDJSON event store.
 *
 * - Zero synchronous filesystem I/O.
 * - Linearizes writes through a non-blocking FIFO AsyncWriteQueue.
 * - Supports O(1)-memory async streaming replay and cryptographic integrity verification.
 * - Maintains a bounded in-memory ring buffer for instant SSE Last-Event-ID resumption.
 */
export class AsyncEventStore {
  public readonly dataDir: string;
  public readonly journalDir: string;
  public readonly snapshotsDir: string;
  public readonly headPath: string;
  public readonly snapshotPath: string;

  private readonly maxEventsPerSegment: number;
  private readonly ringBufferCapacity: number;
  private readonly writeQueue = new AsyncWriteQueue();

  private head: JournalHead = {
    schemaVersion: 1,
    lastSeq: 0,
    lastEventId: null,
    lastHash: GENESIS_HASH,
    activeSegment: 1,
    updatedAt: new Date(0).toISOString()
  };

  private activeSegmentEventCount = 0;
  private ringBuffer: BridgeEvent[] = [];
  private opened = false;

  constructor(options: AsyncEventStoreOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.journalDir = path.join(this.dataDir, 'journal');
    this.snapshotsDir = path.join(this.dataDir, 'snapshots');
    this.headPath = path.join(this.journalDir, 'head.json');
    this.snapshotPath = path.join(this.snapshotsDir, 'latest.json');
    this.maxEventsPerSegment = Math.max(100, options.maxEventsPerSegment ?? 10_000);
    this.ringBufferCapacity = Math.max(100, options.ringBufferCapacity ?? 5_000);
  }

  public getHead(): JournalHead {
    return { ...this.head };
  }

  public getWriteQueueDepth(): number {
    return this.writeQueue.depth;
  }

  /**
   * Non-blocking O(limit) snapshot of the most recent BridgeEvents currently resident in memory.
   * Used to hydrate SSE snapshot audit trails without performing any disk I/O.
   */
  public getRecentRingEvents(limit = 100): BridgeEvent[] {
    const count = Math.max(0, Math.min(this.ringBuffer.length, limit));
    if (count === 0) return [];
    return this.ringBuffer.slice(this.ringBuffer.length - count);
  }

  public async open(): Promise<JournalHead> {
    if (this.opened) return this.getHead();

    await fsp.mkdir(this.journalDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.snapshotsDir, { recursive: true, mode: 0o700 });

    const segments = await this.listSegments();
    const cachedHead = await readJsonAsync<JournalHead>(this.headPath);

    if (segments.length === 0) {
      if (cachedHead && cachedHead.lastSeq > 0) {
        throw new Error(
          `Journal integrity violation: head.json expects globalSeq=${cachedHead.lastSeq}, but no segment files exist.`
        );
      }
      this.head = {
        schemaVersion: 1,
        lastSeq: 0,
        lastEventId: null,
        lastHash: GENESIS_HASH,
        activeSegment: 1,
        updatedAt: new Date().toISOString()
      };
      this.activeSegmentEventCount = 0;
      await atomicWriteJsonAsync(this.headPath, this.head);
      this.opened = true;
      return this.getHead();
    }

    // Stream tail of the latest segment to validate tip & populate ring buffer
    const lastSeg = segments[segments.length - 1]!;
    let lastEvent: BridgeEvent | null = null;
    let lastSegmentLines = 0;
    let prevHash = GENESIS_HASH;
    let expectedSeq = 1;

    // Stream all segments sequentially during boot to verify chain & seed ring buffer
    for (const seg of segments) {
      const segPath = path.join(this.journalDir, seg.filename);
      let segLines = 0;
      for await (const ev of this.readSegmentLines(segPath)) {
        if (ev.globalSeq !== expectedSeq) {
          throw new Error(
            `Journal integrity violation in ${seg.filename}: expected globalSeq=${expectedSeq}, got ${ev.globalSeq}`
          );
        }
        if (ev.prevHash !== prevHash) {
          throw new Error(
            `Journal integrity violation at globalSeq=${ev.globalSeq}: broken prevHash link.`
          );
        }
        const recomputed = computeBridgeEventHash(ev);
        if (recomputed !== ev.hash) {
          throw new Error(
            `Journal integrity violation at globalSeq=${ev.globalSeq}: SHA-256 hash mismatch.`
          );
        }
        prevHash = ev.hash;
        expectedSeq = ev.globalSeq + 1;
        lastEvent = ev;
        segLines++;
        this.pushToRingBuffer(ev);
      }
      if (seg.number === lastSeg.number) {
        lastSegmentLines = segLines;
      }
    }

    if (!lastEvent) {
      this.head = {
        schemaVersion: 1,
        lastSeq: 0,
        lastEventId: null,
        lastHash: GENESIS_HASH,
        activeSegment: lastSeg.number,
        updatedAt: new Date().toISOString()
      };
      this.activeSegmentEventCount = 0;
    } else {
      if (cachedHead && cachedHead.lastSeq > lastEvent.globalSeq) {
        throw new Error(
          `Journal integrity violation: truncated journal (head.json seq=${cachedHead.lastSeq}, disk tip seq=${lastEvent.globalSeq}).`
        );
      }
      if (
        cachedHead &&
        cachedHead.lastSeq === lastEvent.globalSeq &&
        (cachedHead.lastHash !== lastEvent.hash || cachedHead.lastEventId !== lastEvent.id)
      ) {
        throw new Error(
          `Journal integrity violation: head.json disagrees with verified disk tip at globalSeq=${lastEvent.globalSeq}.`
        );
      }
      this.head = {
        schemaVersion: 1,
        lastSeq: lastEvent.globalSeq,
        lastEventId: lastEvent.id,
        lastHash: lastEvent.hash,
        activeSegment: lastSeg.number,
        updatedAt: lastEvent.timestamp
      };
      this.activeSegmentEventCount = lastSegmentLines;
    }

    await atomicWriteJsonAsync(this.headPath, this.head);
    this.opened = true;
    return this.getHead();
  }

  public async append(input: AppendBridgeEventInput): Promise<BridgeEvent> {
    if (!this.opened) {
      await this.open();
    }
    return this.writeQueue.enqueue(async () => this.appendLocked(input));
  }

  public async appendBatch(inputs: AppendBridgeEventInput[]): Promise<BridgeEvent[]> {
    if (inputs.length === 0) return [];
    if (!this.opened) {
      await this.open();
    }
    return this.writeQueue.enqueue(async () => {
      const appended: BridgeEvent[] = [];
      let segmentNumber = this.head.activeSegment;
      let segmentCount = this.activeSegmentEventCount;
      let currentSeq = this.head.lastSeq;
      let currentHash = this.head.lastHash;
      let linesForSegment: string[] = [];

      const flushSegment = async (segNum: number, lines: string[]): Promise<void> => {
        if (lines.length === 0) return;
        const segPath = path.join(this.journalDir, formatSegmentFilename(segNum));
        await fsp.appendFile(segPath, lines.join(''), { encoding: 'utf8', mode: 0o600 });
      };

      for (const input of inputs) {
        if (segmentCount >= this.maxEventsPerSegment) {
          await flushSegment(segmentNumber, linesForSegment);
          linesForSegment = [];
          segmentNumber++;
          segmentCount = 0;
        }

        currentSeq++;
        const event = this.buildSignedEvent(input, currentSeq, currentHash);
        currentHash = event.hash;
        linesForSegment.push(JSON.stringify(event) + '\n');
        segmentCount++;
        appended.push(event);
      }

      await flushSegment(segmentNumber, linesForSegment);

      const last = appended[appended.length - 1]!;
      this.head = {
        schemaVersion: 1,
        lastSeq: last.globalSeq,
        lastEventId: last.id,
        lastHash: last.hash,
        activeSegment: segmentNumber,
        updatedAt: last.timestamp
      };
      this.activeSegmentEventCount = segmentCount;
      await atomicWriteJsonAsync(this.headPath, this.head);

      for (const ev of appended) {
        this.pushToRingBuffer(ev);
      }

      return appended;
    });
  }

  private async appendLocked(input: AppendBridgeEventInput): Promise<BridgeEvent> {
    let segmentNumber = this.head.activeSegment;
    let segmentCount = this.activeSegmentEventCount;

    if (segmentCount >= this.maxEventsPerSegment) {
      segmentNumber++;
      segmentCount = 0;
    }

    const nextSeq = this.head.lastSeq + 1;
    const fullEvent = this.buildSignedEvent(input, nextSeq, this.head.lastHash);

    const segPath = path.join(this.journalDir, formatSegmentFilename(segmentNumber));
    await fsp.appendFile(segPath, JSON.stringify(fullEvent) + '\n', {
      encoding: 'utf8',
      mode: 0o600
    });

    this.head = {
      schemaVersion: 1,
      lastSeq: fullEvent.globalSeq,
      lastEventId: fullEvent.id,
      lastHash: fullEvent.hash,
      activeSegment: segmentNumber,
      updatedAt: fullEvent.timestamp
    };
    this.activeSegmentEventCount = segmentCount + 1;
    await atomicWriteJsonAsync(this.headPath, this.head);
    this.pushToRingBuffer(fullEvent);

    return fullEvent;
  }

  private buildSignedEvent(
    input: AppendBridgeEventInput,
    globalSeq: number,
    prevHash: string
  ): BridgeEvent {
    const id = generateUlid();
    const timestamp = normalizeIsoTimestamp(input.timestamp);
    const sanitizedPayload = redactObjectDeep(input.payload);

    const base = {
      schemaVersion: 1 as const,
      id,
      globalSeq,
      timestamp,
      type: input.type,
      actorId: input.actorId,
      tenantId: input.tenantId,
      groupId: input.groupId,
      repoId: input.repoId,
      ownerId: input.ownerId,
      correlationId: input.correlationId,
      causationId: input.causationId,
      payload: sanitizedPayload,
      prevHash
    };

    const hash = computeBridgeEventHash(base);
    return BridgeEventSchema.parse({ ...base, hash });
  }

  private pushToRingBuffer(event: BridgeEvent): void {
    this.ringBuffer.push(event);
    if (this.ringBuffer.length > this.ringBufferCapacity) {
      this.ringBuffer.splice(0, this.ringBuffer.length - this.ringBufferCapacity);
    }
  }

  /**
   * Non-blocking O(1)-memory async generator streaming BridgeEvents starting from `fromSeq`.
   * Uses the hot in-memory ring buffer whenever possible, falling back seamlessly to disk streaming.
   */
  public async *streamEvents(fromSeq = 1): AsyncGenerator<BridgeEvent> {
    if (!this.opened) {
      await this.open();
    }

    const clampedStart = Math.max(1, fromSeq);
    if (clampedStart > this.head.lastSeq) return;

    const firstBuffered = this.ringBuffer[0];
    if (firstBuffered && clampedStart >= firstBuffered.globalSeq) {
      const snapshot = this.ringBuffer.filter((e) => e.globalSeq >= clampedStart);
      for (const ev of snapshot) {
        yield ev;
      }
      return;
    }

    const segments = await this.listSegments();
    for (const seg of segments) {
      const segPath = path.join(this.journalDir, seg.filename);
      for await (const ev of this.readSegmentLines(segPath)) {
        if (ev.globalSeq >= clampedStart) {
          yield ev;
        }
      }
    }
  }

  public async readEvents(options: {
    sinceSeq?: number;
    untilSeq?: number;
    limit?: number;
  } = {}): Promise<BridgeEvent[]> {
    const start = options.sinceSeq ?? 1;
    const out: BridgeEvent[] = [];
    for await (const ev of this.streamEvents(start)) {
      if (options.untilSeq !== undefined && ev.globalSeq > options.untilSeq) break;
      out.push(ev);
    }
    if (options.limit !== undefined && options.limit > 0 && out.length > options.limit) {
      return out.slice(-options.limit);
    }
    return out;
  }

  public async verifyIntegrity(): Promise<JournalIntegrityReport> {
    await this.writeQueue.drain();
    const errors: string[] = [];
    const segments = await this.listSegments();

    let expectedSeq = 1;
    let expectedPrevHash = GENESIS_HASH;
    let totalEvents = 0;
    let lastHash = GENESIS_HASH;
    let lastSeq = 0;
    let lastEventId: string | null = null;

    for (const seg of segments) {
      const segPath = path.join(this.journalDir, seg.filename);
      const stream = fs.createReadStream(segPath, { encoding: 'utf8' });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      let lineNo = 0;

      for await (const line of rl) {
        lineNo++;
        const trimmed = line.trim();
        if (!trimmed) continue;

        let ev: BridgeEvent;
        try {
          ev = BridgeEventSchema.parse(JSON.parse(trimmed));
        } catch (err) {
          errors.push(
            `Corrupt event at ${seg.filename}:${lineNo}: ${err instanceof Error ? err.message : String(err)}`
          );
          continue;
        }

        if (ev.globalSeq !== expectedSeq) {
          errors.push(
            `Sequence gap at ${seg.filename}:${lineNo}: expected globalSeq=${expectedSeq}, got ${ev.globalSeq}`
          );
        }
        if (ev.prevHash !== expectedPrevHash) {
          errors.push(`Broken hash chain at globalSeq=${ev.globalSeq} (${ev.id}): prevHash mismatch`);
        }
        const recomputed = computeBridgeEventHash(ev);
        if (recomputed !== ev.hash) {
          errors.push(`Tampered event detected at globalSeq=${ev.globalSeq} (${ev.id}): hash mismatch`);
        }

        expectedPrevHash = ev.hash;
        lastHash = ev.hash;
        lastSeq = ev.globalSeq;
        lastEventId = ev.id;
        expectedSeq = ev.globalSeq + 1;
        totalEvents++;
      }
    }

    const diskHead = await readJsonAsync<JournalHead>(this.headPath).catch(() => null);
    if (!diskHead) {
      errors.push('Missing or unreadable journal/head.json');
    } else if (
      diskHead.lastSeq !== lastSeq ||
      diskHead.lastHash !== lastHash ||
      diskHead.lastEventId !== lastEventId
    ) {
      errors.push(
        `Head drift: head.json reports seq=${diskHead.lastSeq} (${diskHead.lastHash.slice(0, 8)}), actual journal tip is seq=${lastSeq} (${lastHash.slice(0, 8)})`
      );
    }

    return {
      valid: errors.length === 0,
      totalEvents,
      segmentsChecked: segments.length,
      headSeq: lastSeq,
      headHash: lastHash,
      errors,
      verifiedAt: new Date().toISOString()
    };
  }

  public async saveSnapshot<T>(payload: {
    lastSeq: number;
    lastHash: string;
    state: T;
  }): Promise<void> {
    const digest = hashObject(payload);
    await atomicWriteJsonAsync(this.snapshotPath, {
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      digest,
      ...payload
    });
  }

  public async loadSnapshot<T>(): Promise<{
    lastSeq: number;
    lastHash: string;
    state: T;
  } | null> {
    try {
      const raw = await readJsonAsync<{
        schemaVersion: number;
        digest: string;
        lastSeq: number;
        lastHash: string;
        state: T;
      }>(this.snapshotPath);
      if (!raw || raw.schemaVersion !== 1) return null;
      const expected = hashObject({
        lastSeq: raw.lastSeq,
        lastHash: raw.lastHash,
        state: raw.state
      });
      if (expected !== raw.digest) return null;
      return {
        lastSeq: raw.lastSeq,
        lastHash: raw.lastHash,
        state: raw.state
      };
    } catch {
      return null;
    }
  }

  public async drain(): Promise<void> {
    await this.writeQueue.drain();
  }

  private async listSegments(): Promise<Array<{ number: number; filename: string }>> {
    try {
      const entries = await fsp.readdir(this.journalDir);
      const parsed: Array<{ number: number; filename: string }> = [];
      for (const entry of entries) {
        const num = parseSegmentNumber(entry);
        if (num !== null) {
          parsed.push({ number: num, filename: entry });
        }
      }
      parsed.sort((a, b) => a.number - b.number);
      return parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw err;
    }
  }

  private async *readSegmentLines(segmentPath: string): AsyncGenerator<BridgeEvent> {
    const stream = fs.createReadStream(segmentPath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      yield BridgeEventSchema.parse(JSON.parse(trimmed));
    }
  }
}
