import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import zlib from 'node:zlib';
import {
  SUPPORTED_SSE_ENCODINGS,
  createSseCompressionStream,
  negotiateEncoding,
  type SseEncoding
} from '../core/compression.js';
import {
  AuthenticatedPrincipal,
  BridgeEvent,
  IngestedStreamEventView,
  JournalIntegrityReport,
  SseFilter
} from '../core/types.js';
import { generateUlid } from '../core/ulid.js';
import { canReadBridgeEvent, canReadGroup, canReadRepo } from '../domain/rbac.js';
import { BridgeProjection } from '../projections/bridge-projection.js';
import { AsyncEventStore } from '../store/async-event-store.js';

export interface SseRuntimeMeta {
  devHeaderAuth: boolean;
  localAuthEnabled?: boolean;
  localNeedsSetup?: boolean;
  localAdminEmail?: string | null;
  googleOAuthEnabled?: boolean;
  googleOAuthMode?: 'gis' | 'oauth_code' | null;
  googleClientId?: string | null;
  simulatorAvailable: boolean;
  simulatorRunning: boolean;
  viewerName?: string;
  platform?: string;
  version?: string;
  listenPort?: number;
}

export interface SseHubOptions {
  heartbeatMs?: number;
  maxClientQueue?: number;
  maxReplayCatchupEvents?: number;
  runtimeMetaProvider?: () => SseRuntimeMeta;
}

interface SseClient {
  id: string;
  actor: AuthenticatedPrincipal;
  filter: SseFilter;
  res: ServerResponse;
  encoding: SseEncoding | 'identity';
  compressor?: zlib.Gzip | zlib.Deflate;
  flushScheduled: boolean;
  pendingFrames: string[];
  draining: boolean;
  needsResync: boolean;
  closed: boolean;
  connectedAt: string;
  framesSent: number;
  droppedFrames: number;
}

export interface SseHubStats {
  activeClients: number;
  totalConnections: number;
  totalFramesSent: number;
  totalDroppedFrames: number;
  eventLoopLagMs: number;
}

function formatSseFrame(eventName: string, data: unknown, id?: string | number): string {
  const parts: string[] = [];
  if (id !== undefined) parts.push(`id: ${id}`);
  parts.push(`event: ${eventName}`);
  parts.push(`data: ${JSON.stringify(data)}`);
  return parts.join('\n') + '\n\n';
}

/**
 * Non-blocking, backpressure-aware, RBAC-enforced Server-Sent Events (SSE) fan-out hub.
 *
 * - Never blocks the event loop or healthy consumers when a slow client stalls.
 * - Filters every frame against the client's authenticated RBAC permissions & scope filters.
 * - Supports `Last-Event-ID` cursor resumption and automatic `resync` coalescing.
 */
export class SseHub {
  private readonly store: AsyncEventStore;
  private readonly projection: BridgeProjection;
  private readonly heartbeatMs: number;
  private readonly maxClientQueue: number;
  private readonly maxReplayCatchupEvents: number;
  private runtimeMetaProvider: () => SseRuntimeMeta;

  private readonly clients = new Map<string, SseClient>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lagProbeTimer: NodeJS.Timeout | null = null;
  private lastLagCheckMs = performance.now();
  private measuredLoopLagMs = 0;

  private totalConnections = 0;
  private totalFramesSent = 0;
  private totalDroppedFrames = 0;

  constructor(store: AsyncEventStore, projection: BridgeProjection, options: SseHubOptions = {}) {
    this.store = store;
    this.projection = projection;
    this.heartbeatMs = Math.max(2_000, options.heartbeatMs ?? 15_000);
    this.maxClientQueue = Math.max(16, options.maxClientQueue ?? 256);
    this.maxReplayCatchupEvents = Math.max(20, options.maxReplayCatchupEvents ?? 200);
    this.runtimeMetaProvider =
      options.runtimeMetaProvider ??
      (() => ({
        devHeaderAuth: false,
        simulatorAvailable: false,
        simulatorRunning: false
      }));
  }

  public setRuntimeMetaProvider(provider: () => SseRuntimeMeta): void {
    this.runtimeMetaProvider = provider;
  }

  public start(): void {
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        this.broadcastHeartbeat();
      }, this.heartbeatMs);
      this.heartbeatTimer.unref();
    }

    if (!this.lagProbeTimer) {
      this.lastLagCheckMs = performance.now();
      this.lagProbeTimer = setInterval(() => {
        const now = performance.now();
        const drift = Math.max(0, now - this.lastLagCheckMs - 1000);
        this.measuredLoopLagMs = Math.round(drift * 100) / 100;
        this.lastLagCheckMs = now;
      }, 1000);
      this.lagProbeTimer.unref();
    }
  }

  public stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.lagProbeTimer) {
      clearInterval(this.lagProbeTimer);
      this.lagProbeTimer = null;
    }
    for (const client of this.clients.values()) {
      this.closeClient(client);
    }
    this.clients.clear();
  }

  public getStats(): SseHubStats {
    return {
      activeClients: this.clients.size,
      totalConnections: this.totalConnections,
      totalFramesSent: this.totalFramesSent,
      totalDroppedFrames: this.totalDroppedFrames,
      eventLoopLagMs: this.measuredLoopLagMs
    };
  }

  public async handleConnection(
    req: IncomingMessage,
    res: ServerResponse,
    actor: AuthenticatedPrincipal,
    filter: SseFilter,
    lastEventIdRaw?: string
  ): Promise<void> {
    const encoding = negotiateEncoding(req?.headers?.['accept-encoding'], SUPPORTED_SSE_ENCODINGS);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Vary', 'Accept-Encoding');

    let compressor: zlib.Gzip | zlib.Deflate | undefined;
    if (encoding !== 'identity') {
      res.setHeader('Content-Encoding', encoding);
      compressor = createSseCompressionStream(encoding);
      compressor.pipe(res);
    }
    res.flushHeaders?.();

    const client: SseClient = {
      id: `sse_${generateUlid()}`,
      actor,
      filter,
      res,
      encoding,
      ...(compressor ? { compressor } : {}),
      flushScheduled: false,
      pendingFrames: [],
      draining: false,
      needsResync: false,
      closed: false,
      connectedAt: new Date().toISOString(),
      framesSent: 0,
      droppedFrames: 0
    };

    this.clients.set(client.id, client);
    this.totalConnections++;

    const cleanup = () => {
      if (!client.closed) {
        client.closed = true;
        this.clients.delete(client.id);
        if (client.compressor && !client.compressor.destroyed) {
          client.compressor.destroy();
        }
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    if (compressor) {
      compressor.on('error', cleanup);
      compressor.on('close', cleanup);
      compressor.on('drain', () => {
        this.onClientDrain(client);
      });
    } else {
      res.on('drain', () => {
        this.onClientDrain(client);
      });
    }

    // Advise reconnect delay
    this.enqueueFrame(client, 'retry: 3000\n\n');

    const lastSeqParsed = lastEventIdRaw ? Number.parseInt(lastEventIdRaw, 10) : Number.NaN;
    const currentSeq = this.projection.lastSeq;

    if (
      Number.isSafeInteger(lastSeqParsed) &&
      lastSeqParsed > 0 &&
      lastSeqParsed < currentSeq &&
      currentSeq - lastSeqParsed <= this.maxReplayCatchupEvents
    ) {
      // Stream missed authorized events asynchronously from the event store
      for await (const ev of this.store.streamEvents(lastSeqParsed + 1)) {
        if (client.closed) return;
        this.dispatchEventToClient(client, ev);
      }
      // Also push a fresh snapshot so sliding-window metrics align immediately
      this.sendSnapshotToClient(client, 'snapshot');
    } else {
      this.sendSnapshotToClient(client, 'snapshot');
    }

    if (filter.historyMode === 'window' && !client.closed) {
      await this.streamHistoryWindowToClient(client);
    }
  }

  /**
   * Streams historical authorized events across [sinceMs, untilMs] (including beginning of time when
   * sinceMs=0) over the existing SSE connection in non-blocking chunks with zero REST read polling.
   */
  private async streamHistoryWindowToClient(client: SseClient): Promise<void> {
    const sinceMs =
      typeof client.filter.sinceMs === 'number' && Number.isFinite(client.filter.sinceMs)
        ? Math.max(0, client.filter.sinceMs)
        : 0;
    const untilMs =
      typeof client.filter.untilMs === 'number' && Number.isFinite(client.filter.untilMs)
        ? client.filter.untilMs
        : undefined;
    const maxEvents = Math.max(100, Math.min(20_000, client.filter.maxHistoryEvents ?? 5_000));
    const chunkSize = 250;

    let batch: IngestedStreamEventView[] = [];
    const auditBuffer: Array<{
      globalSeq: number;
      id: string;
      timestamp: string;
      type: string;
      actorId: string;
      tenantId?: string;
      groupId?: string;
      repoId?: string;
      ownerId?: string;
      hash: string;
    }> = [];
    let chunkIndex = 0;
    let deliveredCount = 0;
    let totalMatched = 0;
    let truncated = false;
    let earliestMatchedAt: string | null = null;
    let latestMatchedAt: string | null = null;

    const flushBatch = async (): Promise<void> => {
      if (batch.length === 0 || client.closed) return;
      const events = batch;
      batch = [];
      chunkIndex += 1;
      this.enqueueFrame(
        client,
        formatSseFrame('history.batch', {
          chunkIndex,
          sinceMs,
          untilMs: untilMs ?? null,
          events
        })
      );
      // Yield back to event loop so ingestion and other SSE clients stay non-blocking
      await new Promise<void>((resolve) => setImmediate(resolve));
    };

    for await (const ev of this.store.streamEvents(1)) {
      if (client.closed) return;

      const tsMs = Date.parse(ev.timestamp);
      if (Number.isFinite(tsMs)) {
        if (tsMs < sinceMs) continue;
        if (untilMs !== undefined && tsMs > untilMs) continue;
      }

      if (ev.type === 'stream.event.ingested' && ev.repoId) {
        const repo = this.projection.repos[ev.repoId];
        if (!repo || repo.status === 'archived') continue;
        const parentTenant = this.projection.tenants[repo.tenantId];
        const parentGroup = this.projection.groups[repo.groupId];
        if (!parentTenant || parentTenant.status !== 'active') continue;
        if (!parentGroup || parentGroup.status !== 'active') continue;
        if (client.filter.repoId && repo.repoId !== client.filter.repoId) continue;
        if (client.filter.groupId && repo.groupId !== client.filter.groupId) continue;
        if (client.filter.tenantId && repo.tenantId !== client.filter.tenantId) continue;
        if (client.filter.ownerId && repo.ownerId !== client.filter.ownerId) continue;
        if (!canReadRepo(this.projection, client.actor, repo.repoId)) continue;

        const view = this.projection.buildStreamEventViewFromBridgeEvent(ev, repo);
        if (!view) continue;

        totalMatched += 1;
        if (!earliestMatchedAt || ev.timestamp < earliestMatchedAt) earliestMatchedAt = ev.timestamp;
        if (!latestMatchedAt || ev.timestamp > latestMatchedAt) latestMatchedAt = ev.timestamp;

        if (deliveredCount < maxEvents) {
          batch.push(view);
          deliveredCount += 1;
          if (batch.length >= chunkSize) {
            await flushBatch();
          }
        } else {
          truncated = true;
        }
      }

      if (
        canReadBridgeEvent(this.projection, client.actor, ev) &&
        this.matchesScopeFilter(ev, client.filter)
      ) {
        auditBuffer.push({
          globalSeq: ev.globalSeq,
          id: ev.id,
          timestamp: ev.timestamp,
          type: ev.type,
          actorId: ev.actorId,
          tenantId: ev.tenantId,
          groupId: ev.groupId,
          repoId: ev.repoId,
          ownerId: ev.ownerId,
          hash: ev.hash
        });
        if (auditBuffer.length > 120) {
          auditBuffer.shift();
        }
      }
    }

    if (client.closed) return;
    await flushBatch();

    if (client.closed) return;
    this.enqueueFrame(
      client,
      formatSseFrame('history.complete', {
        sinceMs,
        untilMs: untilMs ?? null,
        deliveredCount,
        totalMatched,
        truncated,
        earliestEventAt: earliestMatchedAt,
        latestEventAt: latestMatchedAt,
        auditEvents: auditBuffer,
        journalBounds: this.projection.getVisibleJournalBounds(client.actor, client.filter)
      })
    );
  }

  /**
   * Non-blocking fan-out of newly persisted BridgeEvents to all connected SSE clients.
   */
  public publish(events: BridgeEvent[]): void {
    if (this.clients.size === 0 || events.length === 0) return;
    // Schedule fan-out on the next turn so ingestion ACK returns without waiting on SSE formatting
    setImmediate(() => {
      for (const ev of events) {
        for (const client of this.clients.values()) {
          if (client.closed) continue;
          this.dispatchEventToClient(client, ev);
        }
      }
    });
  }

  private matchesScopeFilter(event: BridgeEvent, filter: SseFilter): boolean {
    if (filter.repoId && event.repoId && event.repoId !== filter.repoId) return false;
    if (filter.groupId && event.groupId && event.groupId !== filter.groupId) return false;
    if (filter.tenantId && event.tenantId && event.tenantId !== filter.tenantId) return false;
    if (filter.ownerId && event.ownerId && event.ownerId !== filter.ownerId) return false;
    return true;
  }

  private dispatchEventToClient(client: SseClient, event: BridgeEvent): void {
    // Check if an RBAC revocation directly affected this connected client so we force an authorized resync
    const affectedPrincipalId =
      typeof event.payload.principalId === 'string' ? event.payload.principalId : null;
    const isSelfPermissionChange =
      affectedPrincipalId === client.actor.principalId &&
      (event.type === 'tenant.role.revoked' ||
        event.type === 'tenant.role.granted' ||
        event.type === 'group.role.revoked' ||
        event.type === 'group.role.granted' ||
        event.type === 'repo.role.revoked' ||
        event.type === 'repo.role.granted');

    if (isSelfPermissionChange) {
      this.sendSnapshotToClient(client, 'resync');
      return;
    }

    // If a repo moved out of a category the client could read into one they cannot read, emit resync
    if (event.type === 'repo.moved') {
      const prevGroupId =
        typeof event.payload.previousGroupId === 'string' ? event.payload.previousGroupId : '';
      const canReadNow = event.repoId ? canReadRepo(this.projection, client.actor, event.repoId) : false;
      const couldReadBefore = prevGroupId ? canReadGroup(this.projection, client.actor, prevGroupId) : false;
      if (!canReadNow && couldReadBefore) {
        this.sendSnapshotToClient(client, 'resync');
        return;
      }
    }

    // If a repo the client could read was merged into a target they cannot read (or out of their filter scope), emit resync
    if (event.type === 'repo.merged') {
      const sourceRepoId =
        typeof event.payload.sourceRepoId === 'string' ? event.payload.sourceRepoId : '';
      const sourceGroupId =
        typeof event.payload.sourceGroupId === 'string' ? event.payload.sourceGroupId : '';
      const targetRepoId =
        typeof event.payload.targetRepoId === 'string'
          ? event.payload.targetRepoId
          : (event.repoId ?? '');
      const targetGroupId =
        typeof event.payload.targetGroupId === 'string'
          ? event.payload.targetGroupId
          : (event.groupId ?? '');
      const canReadTarget = targetRepoId ? canReadRepo(this.projection, client.actor, targetRepoId) : false;
      const canReadSource = sourceRepoId ? canReadRepo(this.projection, client.actor, sourceRepoId) : false;
      const leavesFilterScope =
        canReadSource &&
        ((Boolean(client.filter.repoId) && client.filter.repoId === sourceRepoId) ||
          (Boolean(client.filter.groupId) &&
            client.filter.groupId === sourceGroupId &&
            client.filter.groupId !== targetGroupId));
      if ((!canReadTarget && canReadSource) || leavesFilterScope) {
        this.sendSnapshotToClient(client, 'resync');
        return;
      }
    }

    // If a tenant was merged, ensure any client scoped to the source tenant or without access to target receives resync
    if (event.type === 'tenant.merged') {
      const sourceTenantId =
        typeof event.payload.sourceTenantId === 'string' ? event.payload.sourceTenantId : '';
      const targetTenantId =
        typeof event.payload.targetTenantId === 'string'
          ? event.payload.targetTenantId
          : (event.tenantId ?? '');
      const leavesFilterScope =
        Boolean(sourceTenantId) &&
        Boolean(client.filter.tenantId) &&
        client.filter.tenantId === sourceTenantId &&
        client.filter.tenantId !== targetTenantId;
      if (leavesFilterScope || (sourceTenantId && !canReadBridgeEvent(this.projection, client.actor, event))) {
        this.sendSnapshotToClient(client, 'resync');
        return;
      }
    }

    if (!canReadBridgeEvent(this.projection, client.actor, event)) return;
    if (!this.matchesScopeFilter(event, client.filter)) return;

    if (event.type === 'stream.event.ingested' && event.repoId) {
      const streamView = this.projection.buildRepoStreamView(client.actor, event.repoId);
      if (!streamView) return;
      const latestEvent =
        streamView.recentEvents.find((e) => e.bridgeSeq === event.globalSeq) ??
        streamView.recentEvents[streamView.recentEvents.length - 1] ??
        null;
      const activeAgent = latestEvent?.agent?.id
        ? (streamView.agents.find((a) => a.id === latestEvent.agent!.id) ?? null)
        : null;
      const activeTaskStream = latestEvent?.taskStream?.id
        ? (streamView.taskStreams.find((t) => t.id === latestEvent.taskStream!.id) ?? null)
        : null;

      const payload = {
        bridgeSeq: event.globalSeq,
        bridgeEventId: event.id,
        bridgeHash: event.hash,
        actorId: event.actorId,
        timestamp: event.timestamp,
        repoId: streamView.repoId,
        repoName: streamView.name,
        tenantId: streamView.tenantId,
        tenantName: streamView.tenantName,
        groupId: streamView.groupId,
        groupName: streamView.groupName,
        ownerId: streamView.ownerId,
        ownerDisplayName: streamView.ownerDisplayName,
        streamEvent: latestEvent,
        activeAgent,
        activeTaskStream,
        metrics: streamView.metrics
      };

      this.enqueueFrame(client, formatSseFrame('stream.growth', payload, event.globalSeq));
      return;
    }

    // Topology / RBAC change: deliver concise event + updated authorized snapshot
    const topologyPayload = {
      bridgeSeq: event.globalSeq,
      bridgeEventId: event.id,
      bridgeHash: event.hash,
      timestamp: event.timestamp,
      type: event.type,
      actorId: event.actorId,
      tenantId: event.tenantId,
      groupId: event.groupId,
      repoId: event.repoId,
      ownerId: event.ownerId,
      payload: event.payload,
      snapshot: this.buildClientSnapshotPayload(client)
    };
    this.enqueueFrame(client, formatSseFrame('topology.changed', topologyPayload, event.globalSeq));
  }

  private buildClientSnapshotPayload(client: SseClient) {
    const meta = this.runtimeMetaProvider();
    const compact = Boolean(client.filter.compact);
    const repoCount = Object.keys(this.projection.repos).length;
    const aggregated = this.projection.buildAggregatedView(client.actor, {
      groupBy: client.filter.groupBy,
      tenantId: client.filter.tenantId,
      groupId: client.filter.groupId,
      ownerId: client.filter.ownerId,
      repoId: client.filter.repoId,
      compact,
      ...(repoCount > 24 ? { maxRecentEventsPerRepo: 20 } : {})
    });

    const allPrincipals = compact ? [] : this.projection.listActiveSanitizedPrincipals();
    const visiblePrincipals = compact
      ? []
      : (
          client.actor.isSystemAdmin || meta.devHeaderAuth
            ? allPrincipals
            : allPrincipals.filter((p) => p.principalId === client.actor.principalId)
        ).sort((a, b) => a.principalId.localeCompare(b.principalId));

    const visibleDeviceKeys = compact ? [] : this.projection.listVisibleDeviceKeys(client.actor);

    const archivedStreams = compact
      ? []
      : this.projection.listVisibleArchivedRepos(client.actor, {
          tenantId: client.filter.tenantId,
          groupId: client.filter.groupId,
          ownerId: client.filter.ownerId,
          repoId: client.filter.repoId
        });

    const recentAuditEvents = compact
      ? []
      : this.store
          .getRecentRingEvents(300)
          .filter(
            (ev) =>
              canReadBridgeEvent(this.projection, client.actor, ev) &&
              this.matchesScopeFilter(ev, client.filter)
          )
          .slice(-60)
          .map((ev) => ({
            globalSeq: ev.globalSeq,
            id: ev.id,
            timestamp: ev.timestamp,
            type: ev.type,
            actorId: ev.actorId,
            tenantId: ev.tenantId,
            groupId: ev.groupId,
            repoId: ev.repoId,
            ownerId: ev.ownerId,
            hash: ev.hash
          }));

    return {
      bridgeSeq: this.projection.lastSeq,
      bridgeHash: this.projection.lastHash,
      actor: client.actor,
      aggregated,
      archivedStreams,
      journalBounds: this.projection.getVisibleJournalBounds(client.actor, client.filter),
      tenants: this.projection.listVisibleTenants(client.actor),
      groups: this.projection.listVisibleGroups(client.actor, client.filter.tenantId),
      principals: visiblePrincipals,
      deviceKeys: visibleDeviceKeys,
      recentAuditEvents,
      server: {
        devHeaderAuth: meta.devHeaderAuth,
        localAuthEnabled: meta.localAuthEnabled !== false,
        localNeedsSetup: Boolean(meta.localNeedsSetup),
        localAdminEmail: meta.localAdminEmail ?? null,
        googleOAuthEnabled: Boolean(meta.googleOAuthEnabled),
        googleOAuthMode: meta.googleOAuthMode ?? null,
        googleClientId: meta.googleClientId ?? null,
        simulatorAvailable: meta.simulatorAvailable,
        simulatorRunning: meta.simulatorRunning,
        viewerName: meta.viewerName ?? 'bridge-main-viewer',
        platform: meta.platform ?? 'standalone',
        version: meta.version ?? '0.3.0',
        listenPort: meta.listenPort ?? 8080,
        heartbeatMs: this.heartbeatMs,
        writeQueueDepth: this.store.getWriteQueueDepth(),
        now: new Date().toISOString(),
        sse: this.getStats()
      }
    };
  }

  private sendSnapshotToClient(client: SseClient, eventName: 'snapshot' | 'resync'): void {
    const payload = this.buildClientSnapshotPayload(client);
    this.enqueueFrame(client, formatSseFrame(eventName, payload, this.projection.lastSeq));
  }

  public broadcastRuntimeStatus(): void {
    if (this.clients.size === 0) return;
    const meta = this.runtimeMetaProvider();
    const payload = {
      ts: new Date().toISOString(),
      bridgeSeq: this.projection.lastSeq,
      bridgeHash: this.projection.lastHash,
      simulatorAvailable: meta.simulatorAvailable,
      simulatorRunning: meta.simulatorRunning,
      activeClients: this.clients.size,
      totalFramesSent: this.totalFramesSent,
      totalDroppedFrames: this.totalDroppedFrames,
      writeQueueDepth: this.store.getWriteQueueDepth(),
      eventLoopLagMs: this.measuredLoopLagMs
    };
    const frame = formatSseFrame('runtime.status', payload);
    setImmediate(() => {
      for (const client of this.clients.values()) {
        if (client.closed || client.draining) continue;
        this.enqueueFrame(client, frame);
      }
    });
  }

  public broadcastIntegrityReport(
    requester: AuthenticatedPrincipal,
    report: JournalIntegrityReport
  ): void {
    if (this.clients.size === 0) return;
    const frame = formatSseFrame('integrity.verified', report);
    setImmediate(() => {
      for (const client of this.clients.values()) {
        if (client.closed || client.draining) continue;
        if (client.actor.isSystemAdmin || client.actor.principalId === requester.principalId) {
          this.enqueueFrame(client, frame);
        }
      }
    });
  }

  private broadcastHeartbeat(): void {
    if (this.clients.size === 0) return;
    const meta = this.runtimeMetaProvider();
    const payload = {
      ts: new Date().toISOString(),
      bridgeSeq: this.projection.lastSeq,
      bridgeHash: this.projection.lastHash,
      activeClients: this.clients.size,
      totalFramesSent: this.totalFramesSent,
      totalDroppedFrames: this.totalDroppedFrames,
      writeQueueDepth: this.store.getWriteQueueDepth(),
      simulatorRunning: meta.simulatorRunning,
      eventLoopLagMs: this.measuredLoopLagMs
    };
    const frame = formatSseFrame('heartbeat', payload);
    for (const client of this.clients.values()) {
      if (client.closed || client.draining) continue;
      this.enqueueFrame(client, frame);
    }
  }

  private scheduleCompressorFlush(client: SseClient): void {
    if (!client.compressor || client.flushScheduled || client.closed) return;
    client.flushScheduled = true;
    queueMicrotask(() => {
      client.flushScheduled = false;
      if (
        client.closed ||
        !client.compressor ||
        client.compressor.writableEnded ||
        client.compressor.destroyed
      ) {
        return;
      }
      client.compressor.flush(zlib.constants.Z_SYNC_FLUSH);
    });
  }

  private writeFrameToClient(client: SseClient, frame: string): boolean {
    if (client.compressor) {
      if (client.compressor.writableEnded || client.compressor.destroyed) {
        client.closed = true;
        this.clients.delete(client.id);
        return true;
      }
      const ok = client.compressor.write(frame);
      this.scheduleCompressorFlush(client);
      return ok;
    }
    return client.res.write(frame);
  }

  private enqueueFrame(client: SseClient, frame: string): void {
    if (
      client.closed ||
      client.res.writableEnded ||
      client.res.destroyed ||
      (client.compressor && (client.compressor.writableEnded || client.compressor.destroyed))
    ) {
      client.closed = true;
      this.clients.delete(client.id);
      return;
    }

    if (client.draining) {
      if (client.pendingFrames.length >= this.maxClientQueue) {
        // Backpressure overflow: coalesce stale deltas into a single fresh resync on drain
        const dropped = client.pendingFrames.length + 1;
        client.pendingFrames.length = 0;
        client.needsResync = true;
        client.droppedFrames += dropped;
        this.totalDroppedFrames += dropped;
        return;
      }
      client.pendingFrames.push(frame);
      return;
    }

    const ok = this.writeFrameToClient(client, frame);
    client.framesSent++;
    this.totalFramesSent++;
    if (!ok) {
      client.draining = true;
    }
  }

  private onClientDrain(client: SseClient): void {
    if (client.closed) return;
    client.draining = false;

    if (client.needsResync) {
      client.needsResync = false;
      client.pendingFrames.length = 0;
      this.sendSnapshotToClient(client, 'resync');
      return;
    }

    while (client.pendingFrames.length > 0 && !client.draining && !client.closed) {
      const next = client.pendingFrames.shift()!;
      const ok = this.writeFrameToClient(client, next);
      client.framesSent++;
      this.totalFramesSent++;
      if (!ok) {
        client.draining = true;
        break;
      }
    }
  }

  private closeClient(client: SseClient): void {
    if (client.closed) return;
    client.closed = true;
    try {
      if (client.compressor && !client.compressor.destroyed) {
        if (!client.compressor.writableEnded) {
          client.compressor.end();
        } else {
          client.compressor.destroy();
        }
      } else if (!client.res.writableEnded) {
        client.res.end();
      }
    } catch {
      // Ignore already-closed sockets
    }
  }
}
