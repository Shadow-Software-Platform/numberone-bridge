import type { AggregationGroupBy, JournalIntegrityReport, PromptTraceView } from '../core/types.js';

export interface ViewerStreamEvent {
  repoId: string;
  repoName: string;
  sourceSeq: number;
  type: string;
  category: string;
  harness: string;
  actorKind?: string;
  summary?: string;
  sizeBytes: number;
  latencyMs: number;
  ingestedAt: string;
  sourceTimestamp?: string;
  bridgeSeq?: number;
  bridgeHash?: string;
  promptTrace?: PromptTraceView;
}

export interface ViewerStreamRecord {
  repoId: string;
  tenantId: string;
  tenantName: string;
  groupId: string;
  groupName: string;
  ownerPrincipalId: string;
  ownerDisplayName: string;
  name: string;
  branch?: string;
  totalEvents: number;
  totalBytes: number;
  eventsPerMinute: number;
  bytesPerMinute: number;
  avgLatencyMs: number;
  lastLatencyMs: number;
  lastEventAt?: string;
  hashStatus: string;
  sizeBars: number[];
  latencyBars: number[];
  recentEvents: ViewerStreamEvent[];
}

export interface ViewerServerMeta {
  viewerName: string;
  platform: string;
  version: string;
  listenPort: number;
  devHeaderAuth: boolean;
  simulatorAvailable: boolean;
  simulatorRunning: boolean;
  eventLoopLagMs: number;
  activeClients: number;
  writeQueueDepth: number;
}

export interface ViewerStateSnapshot {
  connectionState: 'connecting' | 'live' | 'reconnecting' | 'unauthorized' | 'disconnected';
  targetUrl: string;
  bridgeSeq: number;
  framesReceived: number;
  framesPerSecond: number;
  reconnectAttempts: number;
  lastError?: string;
  principalId: string;
  server: ViewerServerMeta;
  streams: ViewerStreamRecord[];
  recentEvents: ViewerStreamEvent[];
  integrity?: JournalIntegrityReport;
}

export interface BridgeViewerSseClientOptions {
  bridgeUrl: string;
  token?: string;
  principal?: string;
  groupBy?: AggregationGroupBy;
  tenantId?: string;
  groupId?: string;
  repoId?: string;
  reconnectBaseMs?: number;
  maxReconnectMs?: number;
  onUpdate?: (state: ViewerStateSnapshot, eventType: string, rawPayload?: unknown) => void;
  onRawFrame?: (frame: { id?: string; event: string; data: unknown }) => void;
}

export function computeViewerLatencyMs(ev: {
  latencyMs?: number;
  sourceTimestamp?: string;
  ingestedAt?: string;
}): number {
  if (typeof ev.latencyMs === 'number' && Number.isFinite(ev.latencyMs) && ev.latencyMs >= 0) {
    return Math.round(ev.latencyMs);
  }
  if (ev.sourceTimestamp && ev.ingestedAt) {
    const delta = Date.parse(ev.ingestedAt) - Date.parse(ev.sourceTimestamp);
    if (Number.isFinite(delta) && delta >= 0 && delta < 3_600_000) {
      return Math.round(delta);
    }
  }
  return 0;
}

function normalizeUrlBase(raw: string): string {
  const trimmed = raw.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return trimmed.slice(0, end);
}

/**
 * Pure non-blocking SSE client for `bridge-main-viewer` CLI & Windows/Linux runners.
 * Uses native Node 22 fetch streaming with zero REST GET polling and full Last-Event-ID cursor resume.
 */
export class BridgeViewerSseClient {
  private readonly bridgeUrl: string;
  private readonly token?: string;
  private readonly principal?: string;
  private readonly groupBy: AggregationGroupBy;
  private readonly tenantId?: string;
  private readonly groupId?: string;
  private readonly repoId?: string;
  private readonly reconnectBaseMs: number;
  private readonly maxReconnectMs: number;
  private readonly onUpdate?: (state: ViewerStateSnapshot, eventType: string, rawPayload?: unknown) => void;
  private readonly onRawFrame?: (frame: { id?: string; event: string; data: unknown }) => void;

  private abortController: AbortController | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  private connectionState: ViewerStateSnapshot['connectionState'] = 'disconnected';
  private bridgeSeq = 0;
  private framesReceived = 0;
  private frameTimestamps: number[] = [];
  private reconnectAttempts = 0;
  private lastError?: string;
  private principalId = 'system:admin';
  private integrity?: JournalIntegrityReport;

  private server: ViewerServerMeta = {
    viewerName: 'bridge-main-viewer',
    platform: 'unknown',
    version: '0.2.0',
    listenPort: 8080,
    devHeaderAuth: false,
    simulatorAvailable: false,
    simulatorRunning: false,
    eventLoopLagMs: 0,
    activeClients: 1,
    writeQueueDepth: 0
  };

  private readonly streamsById = new Map<string, ViewerStreamRecord>();
  private readonly recentEvents: ViewerStreamEvent[] = [];

  constructor(options: BridgeViewerSseClientOptions) {
    this.bridgeUrl = normalizeUrlBase(options.bridgeUrl);
    this.token = options.token;
    this.principal = options.principal;
    this.groupBy = options.groupBy ?? 'tenant';
    this.tenantId = options.tenantId;
    this.groupId = options.groupId;
    this.repoId = options.repoId;
    this.reconnectBaseMs = Math.max(250, options.reconnectBaseMs ?? 750);
    this.maxReconnectMs = Math.max(1000, options.maxReconnectMs ?? 12_000);
    this.onUpdate = options.onUpdate;
    this.onRawFrame = options.onRawFrame;
  }

  public start(): void {
    this.stopped = false;
    void this.connectLoop(false);
  }

  public forceResync(): void {
    this.bridgeSeq = 0;
    this.abortController?.abort();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (!this.stopped) {
      void this.connectLoop(true);
    }
  }

  public stop(): void {
    this.stopped = true;
    this.connectionState = 'disconnected';
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.abortController?.abort();
    this.abortController = null;
  }

  public async sendVerifyIntegrity(): Promise<JournalIntegrityReport | null> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    } else if (this.principal) {
      headers['X-Bridge-Principal'] = this.principal;
    }
    const res = await fetch(`${this.bridgeUrl}/api/v1/integrity/verify`, {
      method: 'POST',
      headers,
      body: '{}'
    });
    if (!res.ok) return null;
    const report = (await res.json()) as JournalIntegrityReport;
    this.integrity = report;
    this.emitUpdate('integrity.verified', report);
    return report;
  }

  public getState(): ViewerStateSnapshot {
    const now = Date.now();
    const cutoff = now - 5000;
    while (this.frameTimestamps.length > 0 && this.frameTimestamps[0]! < cutoff) {
      this.frameTimestamps.shift();
    }
    const fps = Math.round((this.frameTimestamps.length / 5) * 10) / 10;

    return {
      connectionState: this.connectionState,
      targetUrl: this.bridgeUrl,
      bridgeSeq: this.bridgeSeq,
      framesReceived: this.framesReceived,
      framesPerSecond: fps,
      reconnectAttempts: this.reconnectAttempts,
      lastError: this.lastError,
      principalId: this.principalId,
      server: { ...this.server },
      streams: Array.from(this.streamsById.values()).sort(
        (a, b) =>
          a.tenantName.localeCompare(b.tenantName) ||
          a.groupName.localeCompare(b.groupName) ||
          a.name.localeCompare(b.name)
      ),
      recentEvents: this.recentEvents.slice(0, 40),
      integrity: this.integrity
    };
  }

  private buildSseUrl(fresh: boolean): string {
    const params = new URLSearchParams({ groupBy: this.groupBy });
    if (this.tenantId) params.set('tenantId', this.tenantId);
    if (this.groupId) params.set('groupId', this.groupId);
    if (this.repoId) params.set('repoId', this.repoId);
    if (!fresh && this.bridgeSeq > 0) {
      params.set('lastEventId', String(this.bridgeSeq));
    }
    if (!this.token && this.principal) {
      params.set('principal', this.principal);
    }
    return `${this.bridgeUrl}/api/v1/sse?${params.toString()}`;
  }

  private async connectLoop(fresh: boolean): Promise<void> {
    if (this.stopped) return;
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;

    this.connectionState = this.framesReceived === 0 ? 'connecting' : 'reconnecting';
    this.emitUpdate('transport.state');

    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'Accept-Encoding': 'gzip, deflate',
      'Cache-Control': 'no-cache'
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    } else if (this.principal) {
      headers['X-Bridge-Principal'] = this.principal;
    }
    if (!fresh && this.bridgeSeq > 0) {
      headers['Last-Event-ID'] = String(this.bridgeSeq);
    }

    try {
      const res = await fetch(this.buildSseUrl(fresh), {
        headers,
        signal: controller.signal
      });

      if (res.status === 401 || res.status === 403) {
        this.connectionState = 'unauthorized';
        this.lastError = `HTTP ${res.status} — Bearer token required or rejected`;
        this.emitUpdate('transport.unauthorized');
        return;
      }

      if (!res.ok || !res.body) {
        throw new Error(`SSE HTTP ${res.status}`);
      }

      this.connectionState = 'live';
      this.reconnectAttempts = 0;
      this.lastError = undefined;
      this.emitUpdate('transport.open');

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!this.stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let splitIdx: number;
        while ((splitIdx = buffer.indexOf('\n\n')) !== -1) {
          const rawFrame = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);
          this.processRawFrame(rawFrame);
        }
      }
    } catch (err) {
      if (this.stopped || controller.signal.aborted) return;
      this.lastError = err instanceof Error ? err.message : String(err);
    }

    if (!this.stopped) {
      this.reconnectAttempts += 1;
      this.connectionState = 'reconnecting';
      this.emitUpdate('transport.reconnecting');
      const delay = Math.min(
        this.maxReconnectMs,
        this.reconnectBaseMs * Math.pow(1.6, Math.min(this.reconnectAttempts - 1, 6))
      );
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        void this.connectLoop(false);
      }, delay);
      this.reconnectTimer.unref();
    }
  }

  private processRawFrame(rawFrame: string): void {
    const lines = rawFrame.split(/\r?\n/);
    let id: string | undefined;
    let event = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    } catch {
      return;
    }

    this.framesReceived += 1;
    this.frameTimestamps.push(Date.now());
    if (id) {
      const seqNum = Number.parseInt(id, 10);
      if (Number.isFinite(seqNum) && seqNum > this.bridgeSeq) {
        this.bridgeSeq = seqNum;
      }
    }

    this.onRawFrame?.({ id, event, data: parsed });

    switch (event) {
      case 'snapshot':
      case 'resync':
        this.applySnapshot(parsed);
        break;
      case 'stream.growth':
        this.applyStreamGrowth(parsed);
        break;
      case 'heartbeat':
        this.applyHeartbeat(parsed);
        break;
      case 'runtime.status':
        this.applyRuntimeStatus(parsed);
        break;
      case 'integrity.verified':
        this.integrity = parsed as unknown as JournalIntegrityReport;
        break;
      default:
        break;
    }

    this.emitUpdate(event, parsed);
  }

  private applySnapshot(payload: Record<string, unknown>): void {
    if (typeof payload.bridgeSeq === 'number' && payload.bridgeSeq > this.bridgeSeq) {
      this.bridgeSeq = payload.bridgeSeq;
    }
    const actor = payload.actor as { principalId?: string } | undefined;
    if (actor?.principalId) this.principalId = actor.principalId;

    const srv = payload.server as Record<string, unknown> | undefined;
    if (srv) {
      this.applyRuntimeStatus(srv);
    }

    const agg = payload.aggregated as {
      buckets?: Array<{
        streams?: Array<Record<string, unknown>>;
      }>;
    } | undefined;

    this.streamsById.clear();
    const collectedEvents: ViewerStreamEvent[] = [];

    for (const bucket of agg?.buckets ?? []) {
      for (const s of bucket.streams ?? []) {
        const repoId = String(s.repoId ?? '');
        if (!repoId) continue;
        const recentRaw = Array.isArray(s.recentEvents) ? (s.recentEvents as Array<Record<string, unknown>>) : [];
        const events: ViewerStreamEvent[] = recentRaw.map((ev) => {
          const latencyMs = computeViewerLatencyMs({
            latencyMs: typeof ev.latencyMs === 'number' ? ev.latencyMs : undefined,
            sourceTimestamp: typeof ev.sourceTimestamp === 'string' ? ev.sourceTimestamp : undefined,
            ingestedAt: typeof ev.ingestedAt === 'string' ? ev.ingestedAt : undefined
          });
          const promptTrace =
            ev.promptTrace && typeof ev.promptTrace === 'object' && !Array.isArray(ev.promptTrace)
              ? (ev.promptTrace as PromptTraceView)
              : undefined;
          return {
            repoId,
            repoName: String(s.name ?? repoId),
            sourceSeq: Number(ev.sourceSeq ?? 0),
            type: String(ev.type ?? 'stream.event'),
            category: String(ev.category ?? 'workspace'),
            harness: String(ev.harness ?? 'n1'),
            actorKind: typeof ev.actorKind === 'string' ? ev.actorKind : undefined,
            summary: typeof ev.summary === 'string' ? ev.summary : undefined,
            sizeBytes: Number(ev.payloadBytes ?? ev.sizeBytes ?? 0),
            latencyMs,
            ingestedAt: String(ev.ingestedAt ?? new Date().toISOString()),
            sourceTimestamp: typeof ev.sourceTimestamp === 'string' ? ev.sourceTimestamp : undefined,
            ...(promptTrace ? { promptTrace } : {})
          };
        });

        const avgLatency =
          events.length > 0
            ? Math.round(events.reduce((acc, e) => acc + e.latencyMs, 0) / events.length)
            : 0;

        const sizeBars = events.slice(-12).map((e) => e.sizeBytes);
        const latencyBars = events.slice(-12).map((e) => e.latencyMs);

        const m = (s.metrics as Record<string, unknown> | undefined) ?? s;
        const ownerId = String(s.ownerId ?? s.ownerPrincipalId ?? '');
        const rec: ViewerStreamRecord = {
          repoId,
          tenantId: String(s.tenantId ?? ''),
          tenantName: String(s.tenantName ?? s.tenantId ?? 'Tenant'),
          groupId: String(s.groupId ?? ''),
          groupName: String(s.groupName ?? s.groupId ?? 'Group'),
          ownerPrincipalId: ownerId,
          ownerDisplayName: String(s.ownerDisplayName ?? ownerId ?? 'Owner'),
          name: String(s.name ?? repoId),
          branch: typeof s.defaultBranch === 'string' ? s.defaultBranch : undefined,
          totalEvents: Number(m.totalEvents ?? 0),
          totalBytes: Number(m.totalBytes ?? 0),
          eventsPerMinute: Number(m.eventsPerMinute ?? 0),
          bytesPerMinute: Number(m.bytesPerMinute ?? 0),
          avgLatencyMs: avgLatency,
          lastLatencyMs: events[events.length - 1]?.latencyMs ?? avgLatency,
          lastEventAt: typeof m.lastEventAt === 'string' ? m.lastEventAt : undefined,
          hashStatus: String(m.hashChainStatus ?? m.hashStatus ?? 'verified'),
          sizeBars,
          latencyBars,
          recentEvents: events.slice(-20)
        };
        this.streamsById.set(repoId, rec);
        collectedEvents.push(...events);
      }
    }

    collectedEvents.sort((a, b) => Date.parse(b.ingestedAt) - Date.parse(a.ingestedAt));
    this.recentEvents.length = 0;
    this.recentEvents.push(...collectedEvents.slice(0, 60));
  }

  private applyStreamGrowth(payload: Record<string, unknown>): void {
    const repoId = String(payload.repoId ?? '');
    if (!repoId) return;
    if (typeof payload.bridgeSeq === 'number' && payload.bridgeSeq > this.bridgeSeq) {
      this.bridgeSeq = payload.bridgeSeq;
    }

    const existing = this.streamsById.get(repoId);
    const metrics = payload.metrics as Record<string, unknown> | undefined;
    const rawEv = (payload.streamEvent ?? payload.event) as Record<string, unknown> | undefined;

    const latencyMs = rawEv
      ? computeViewerLatencyMs({
          latencyMs: typeof rawEv.latencyMs === 'number' ? rawEv.latencyMs : undefined,
          sourceTimestamp: typeof rawEv.sourceTimestamp === 'string' ? rawEv.sourceTimestamp : undefined,
          ingestedAt: typeof rawEv.ingestedAt === 'string' ? rawEv.ingestedAt : undefined
        })
      : 0;

    const rawPromptTrace =
      rawEv && rawEv.promptTrace && typeof rawEv.promptTrace === 'object' && !Array.isArray(rawEv.promptTrace)
        ? (rawEv.promptTrace as PromptTraceView)
        : undefined;

    const ev: ViewerStreamEvent | null = rawEv
      ? {
          repoId,
          repoName: String(payload.repoName ?? existing?.name ?? repoId),
          sourceSeq: Number(rawEv.sourceSeq ?? 0),
          type: String(rawEv.type ?? 'stream.event'),
          category: String(rawEv.category ?? 'workspace'),
          harness: String(rawEv.harness ?? 'n1'),
          actorKind: typeof rawEv.actorKind === 'string' ? rawEv.actorKind : undefined,
          summary: typeof rawEv.summary === 'string' ? rawEv.summary : undefined,
          sizeBytes: Number(rawEv.payloadBytes ?? rawEv.sizeBytes ?? 0),
          latencyMs,
          ingestedAt: String(rawEv.ingestedAt ?? new Date().toISOString()),
          sourceTimestamp: typeof rawEv.sourceTimestamp === 'string' ? rawEv.sourceTimestamp : undefined,
          bridgeSeq: typeof payload.bridgeSeq === 'number' ? payload.bridgeSeq : undefined,
          bridgeHash: typeof payload.bridgeHash === 'string' ? payload.bridgeHash : undefined,
          ...(rawPromptTrace ? { promptTrace: rawPromptTrace } : {})
        }
      : null;

    if (existing) {
      if (metrics) {
        if (typeof metrics.totalEvents === 'number') existing.totalEvents = metrics.totalEvents;
        if (typeof metrics.totalBytes === 'number') existing.totalBytes = metrics.totalBytes;
        if (typeof metrics.eventsPerMinute === 'number') existing.eventsPerMinute = metrics.eventsPerMinute;
        if (typeof metrics.bytesPerMinute === 'number') existing.bytesPerMinute = metrics.bytesPerMinute;
        if (typeof metrics.hashChainStatus === 'string') existing.hashStatus = metrics.hashChainStatus;
        else if (typeof metrics.hashStatus === 'string') existing.hashStatus = metrics.hashStatus;
      }
      if (ev) {
        existing.lastEventAt = ev.ingestedAt;
        existing.lastLatencyMs = ev.latencyMs;
        existing.sizeBars = [...existing.sizeBars.slice(-11), ev.sizeBytes];
        existing.latencyBars = [...existing.latencyBars.slice(-11), ev.latencyMs];
        existing.recentEvents = [...existing.recentEvents.slice(-19), ev];
        existing.avgLatencyMs = Math.round(
          existing.latencyBars.reduce((acc, v) => acc + v, 0) / Math.max(1, existing.latencyBars.length)
        );
      }
    }

    if (ev) {
      this.recentEvents.unshift(ev);
      if (this.recentEvents.length > 60) {
        this.recentEvents.length = 60;
      }
    }
  }

  private applyHeartbeat(payload: Record<string, unknown>): void {
    if (typeof payload.bridgeSeq === 'number' && payload.bridgeSeq > this.bridgeSeq) {
      this.bridgeSeq = payload.bridgeSeq;
    }
    if (typeof payload.eventLoopLagMs === 'number') {
      this.server.eventLoopLagMs = payload.eventLoopLagMs;
    }
    if (typeof payload.activeClients === 'number') {
      this.server.activeClients = payload.activeClients;
    }
    if (typeof payload.writeQueueDepth === 'number') {
      this.server.writeQueueDepth = payload.writeQueueDepth;
    }
  }

  private applyRuntimeStatus(srv: Record<string, unknown>): void {
    if (typeof srv.viewerName === 'string') this.server.viewerName = srv.viewerName;
    if (typeof srv.platform === 'string') this.server.platform = srv.platform;
    if (typeof srv.version === 'string') this.server.version = srv.version;
    if (typeof srv.listenPort === 'number') this.server.listenPort = srv.listenPort;
    if (typeof srv.devHeaderAuth === 'boolean') this.server.devHeaderAuth = srv.devHeaderAuth;
    if (typeof srv.simulatorAvailable === 'boolean') this.server.simulatorAvailable = srv.simulatorAvailable;
    if (typeof srv.simulatorRunning === 'boolean') this.server.simulatorRunning = srv.simulatorRunning;
    if (typeof srv.eventLoopLagMs === 'number') this.server.eventLoopLagMs = srv.eventLoopLagMs;
    if (typeof srv.activeClients === 'number') this.server.activeClients = srv.activeClients;
    if (typeof srv.writeQueueDepth === 'number') this.server.writeQueueDepth = srv.writeQueueDepth;
    const sse = srv.sse as Record<string, unknown> | undefined;
    if (sse) {
      if (typeof sse.eventLoopLagMs === 'number') this.server.eventLoopLagMs = sse.eventLoopLagMs;
      if (typeof sse.activeClients === 'number') this.server.activeClients = sse.activeClients;
    }
  }

  private emitUpdate(eventType: string, rawPayload?: unknown): void {
    this.onUpdate?.(this.getState(), eventType, rawPayload);
  }
}
