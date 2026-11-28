import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  AuthenticatedPrincipal,
  NumberOneStreamEvent,
  NumberOneStreamEventSchema
} from '../core/types.js';
import { BridgeEngine } from '../engine/bridge-engine.js';

const EVENT_FILENAME_RX = /^(\d+)-([^/]+)\.json$/;

function parseEventSeq(filename: string): number | null {
  const m = EVENT_FILENAME_RX.exec(filename);
  if (!m?.[1]) return null;
  const seq = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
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
 * `.numberone/stream/events/` directory and streams new events into Number One Bridge
 * (either directly into an embedded `BridgeEngine` or over HTTP).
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
          const fullPath = path.join(this.eventsDir, item.filename);
          const raw = await fsp.readFile(fullPath, 'utf8');
          const parsed = NumberOneStreamEventSchema.parse(JSON.parse(raw));
          events.push(parsed);
          if (parsed.seq > maxChunkSeq) maxChunkSeq = parsed.seq;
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

    const base = this.target.bridgeUrl.replace(/\/+$/, '');
    const url = `${base}/api/v1/repos/${encodeURIComponent(this.target.repoId)}/streams/events`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };
    if (this.target.token) {
      headers.Authorization = `Bearer ${this.target.token}`;
    } else if (this.target.principalHeader) {
      headers['X-Bridge-Principal'] = this.target.principalHeader;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ events })
    });

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      throw new Error(`Bridge HTTP ingest failed (${response.status}): ${bodyText}`);
    }

    const json = (await response.json()) as {
      acceptedCount?: number;
      duplicateCount?: number;
    };
    return {
      acceptedCount: json.acceptedCount ?? events.length,
      duplicateCount: json.duplicateCount ?? 0
    };
  }
}
