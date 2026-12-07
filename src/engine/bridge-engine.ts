import { AsyncWriteQueue } from '../core/async-queue.js';
import {
  hashPassword,
  isPasswordHash,
  MAX_LOCAL_PASSWORD_LENGTH,
  MIN_LOCAL_PASSWORD_LENGTH,
  sanitizePrincipal,
  type SanitizedPrincipalRecord
} from '../core/password.js';
import {
  AggregatedView,
  AggregationGroupBy,
  AppendBridgeEventInput,
  ARCHIVED_CATEGORY_NAME,
  ARCHIVED_CATEGORY_SLUG,
  AuthenticatedPrincipal,
  BridgeEvent,
  DeviceKeyRecord,
  GroupRole,
  JournalHead,
  JournalIntegrityReport,
  RepoRole,
  RepoStreamSummaryView,
  TenantRole
} from '../core/types.js';
import { generateUlid } from '../core/ulid.js';
import {
  BridgeError,
  planArchiveGroup,
  planArchiveRepo,
  planArchiveTenant,
  planCreateGroup,
  planCreateTenant,
  planDeletePrincipal,
  planGrantGroupRole,
  planGrantRepoRole,
  planGrantTenantRole,
  planIngestStreamEvents,
  planPrincipalGrant,
  planMergeRepo,
  planMergeTenant,
  planMoveRepo,
  planRegisterDeviceKey,
  planRegisterPrincipal,
  planRegisterRepo,
  planPrincipalGrantRevocation,
  planRevokeDeviceKey,
  planRevokeGroupRole,
  planRevokeRepoRole,
  planRevokeTenantRole,
  planUpdatePrincipalHash,
  planTransferRepoOwnership,
  planUpdateGroup,
  planUpdatePrincipal,
  planUpdateRepo,
  planUpdateTenant
} from '../domain/commands.js';
import { canReadBridgeEvent, canReadRepo } from '../domain/rbac.js';
import {
  BridgeProjection,
  PROJECTION_SCHEMA_VERSION,
  SerializedBridgeProjection
} from '../projections/bridge-projection.js';
import { SseHub, SseHubOptions } from '../sse/sse-hub.js';
import { AsyncEventStore } from '../store/async-event-store.js';

export interface BridgeEngineOptions {
  dataDir: string;
  maxEventsPerSegment?: number;
  ringBufferCapacity?: number;
  snapshotInterval?: number;
  sse?: SseHubOptions;
}

export type BridgeEventListener = (events: BridgeEvent[]) => void;

/**
 * Core non-blocking event-sourced engine for Number One Bridge.
 *
 * Coordinates:
 *   1. Non-blocking command serialization (`AsyncWriteQueue`) ensuring consistent invariant checks.
 *   2. Cryptographically hash-chained append-only persistence (`AsyncEventStore`).
 *   3. Deterministic incremental CQRS read model (`BridgeProjection`) with async snapshotting.
 *   4. Backpressure-safe RBAC-enforced realtime fan-out (`SseHub`).
 */
export class BridgeEngine {
  public readonly store: AsyncEventStore;
  public readonly projection: BridgeProjection;
  public readonly sseHub: SseHub;

  private readonly commandQueue = new AsyncWriteQueue();
  private readonly snapshotInterval: number;
  private readonly listeners = new Set<BridgeEventListener>();
  private eventsSinceSnapshot = 0;
  private snapshotInFlight = false;
  private started = false;

  constructor(options: BridgeEngineOptions) {
    this.store = new AsyncEventStore({
      dataDir: options.dataDir,
      maxEventsPerSegment: options.maxEventsPerSegment,
      ringBufferCapacity: options.ringBufferCapacity
    });
    this.projection = new BridgeProjection();
    this.sseHub = new SseHub(this.store, this.projection, options.sse);
    this.snapshotInterval = Math.max(50, options.snapshotInterval ?? 500);
  }

  public async start(): Promise<JournalHead> {
    if (this.started) return this.store.getHead();
    const head = await this.store.open();
    await this.hydrateProjection();
    await this.ensureArchivedCategoriesForActiveTenants();
    this.sseHub.start();
    this.started = true;
    return this.store.getHead() ?? head;
  }

  /**
   * Ensures every active Tenant (including those from upgraded pre-existing journals)
   * has a persistent `Archived` category for hiding unused streams.
   */
  public async ensureArchivedCategoriesForActiveTenants(): Promise<void> {
    await this.commandQueue.enqueue(async () => {
      const missing: AppendBridgeEventInput[] = [];
      for (const tenant of Object.values(this.projection.tenants)) {
        if (tenant.status !== 'active') continue;
        if (!this.projection.findArchivedGroupForTenant(tenant.tenantId)) {
          const groupId = `grp_${generateUlid()}`;
          missing.push({
            type: 'group.created',
            actorId: 'system:admin',
            tenantId: tenant.tenantId,
            groupId,
            ownerId: tenant.ownerId,
            payload: {
              groupId,
              tenantId: tenant.tenantId,
              slug: ARCHIVED_CATEGORY_SLUG,
              name: ARCHIVED_CATEGORY_NAME,
              description: 'Persistent category for hidden and unused streams',
              systemCategory: 'archived',
              ownerId: tenant.ownerId
            }
          });
        }
      }
      if (missing.length > 0) {
        await this.commitPlannedEvents(missing);
      }
    });
  }

  public async stop(): Promise<void> {
    this.sseHub.stop();
    await this.commandQueue.drain();
    await this.store.drain();
    if (this.projection.lastSeq > 0) {
      await this.store
        .saveSnapshot({
          lastSeq: this.projection.lastSeq,
          lastHash: this.projection.lastHash,
          state: this.projection.toSnapshot()
        })
        .catch(() => {
          // Non-fatal on shutdown; journal remains the single source of truth
        });
    }
    this.started = false;
  }

  public subscribe(listener: BridgeEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Deterministic full or snapshot-accelerated non-blocking projection rebuild.
   */
  public async hydrateProjection(forceFullReplay = false): Promise<{ replayedEvents: number }> {
    this.projection.reset();
    let startSeq = 1;

    let upgradedFromLegacySnapshot = false;
    if (!forceFullReplay) {
      const snap = await this.store.loadSnapshot<SerializedBridgeProjection>();
      const head = this.store.getHead();
      if (snap && snap.lastSeq <= head.lastSeq) {
        if (snap.state.projectionSchemaVersion === PROJECTION_SCHEMA_VERSION) {
          this.projection.loadFromSnapshot(snap.state);
          startSeq = snap.lastSeq + 1;
        } else {
          upgradedFromLegacySnapshot = true;
        }
      }
    }

    let replayedEvents = 0;
    for await (const ev of this.store.streamEvents(startSeq)) {
      this.projection.applyEvent(ev);
      replayedEvents++;
    }

    if (upgradedFromLegacySnapshot && this.projection.lastSeq > 0) {
      await this.store
        .saveSnapshot({
          lastSeq: this.projection.lastSeq,
          lastHash: this.projection.lastHash,
          state: this.projection.toSnapshot()
        })
        .catch(() => {
          // Non-fatal on upgrade; journal remains the single source of truth
        });
    }

    this.eventsSinceSnapshot = 0;
    return { replayedEvents };
  }

  public async verifyIntegrity(): Promise<JournalIntegrityReport> {
    await this.commandQueue.drain();
    return this.store.verifyIntegrity();
  }

  private async commitPlannedEvents(
    inputs: AppendBridgeEventInput[],
    options?: { coalesceSseToFinalEvent?: boolean }
  ): Promise<BridgeEvent[]> {
    if (inputs.length === 0) return [];
    const appended =
      inputs.length === 1 ? [await this.store.append(inputs[0]!)] : await this.store.appendBatch(inputs);

    for (const ev of appended) {
      this.projection.applyEvent(ev);
    }

    this.eventsSinceSnapshot += appended.length;
    if (this.eventsSinceSnapshot >= this.snapshotInterval && !this.snapshotInFlight) {
      this.scheduleAsyncSnapshot();
    }

    // Fan out non-blockingly to SSE clients and in-process subscribers
    const sseBatch =
      options?.coalesceSseToFinalEvent && appended.length > 1
        ? [appended[appended.length - 1]!]
        : appended;
    this.sseHub.publish(sseBatch);
    if (this.listeners.size > 0) {
      const listeners = Array.from(this.listeners);
      setImmediate(() => {
        for (const fn of listeners) {
          try {
            fn(appended);
          } catch {
            // Listener isolation
          }
        }
      });
    }

    return appended;
  }

  private scheduleAsyncSnapshot(): void {
    this.snapshotInFlight = true;
    this.eventsSinceSnapshot = 0;
    const snap = this.projection.toSnapshot();
    setImmediate(() => {
      this.store
        .saveSnapshot({
          lastSeq: snap.lastSeq,
          lastHash: snap.lastHash,
          state: snap
        })
        .catch(() => {
          // Snapshot failure never affects durability of the event journal
        })
        .finally(() => {
          this.snapshotInFlight = false;
        });
    });
  }

  // ---- Event-Sourced Commands ----

  private async resolveOptionalPasswordHash(input: unknown): Promise<string | undefined> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
    const obj = input as Record<string, unknown>;
    if (typeof obj.passwordHash === 'string' && obj.passwordHash.trim().length > 0) {
      const hash = obj.passwordHash.trim();
      if (!isPasswordHash(hash)) {
        throw new BridgeError(400, 'INVALID_PASSWORD_HASH', 'Invalid scrypt password hash format.');
      }
      return hash;
    }
    if (typeof obj.password === 'string' && obj.password.length > 0) {
      if (obj.password.length < MIN_LOCAL_PASSWORD_LENGTH) {
        throw new BridgeError(
          400,
          'PASSWORD_TOO_SHORT',
          `Password must be at least ${MIN_LOCAL_PASSWORD_LENGTH} characters.`
        );
      }
      if (obj.password.length > MAX_LOCAL_PASSWORD_LENGTH) {
        throw new BridgeError(
          400,
          'PASSWORD_TOO_LONG',
          `Password must not exceed ${MAX_LOCAL_PASSWORD_LENGTH} characters.`
        );
      }
      return hashPassword(obj.password);
    }
    return undefined;
  }

  public async registerPrincipal(actor: AuthenticatedPrincipal, input: unknown) {
    const computedPasswordHash = await this.resolveOptionalPasswordHash(input);
    return this.commandQueue.enqueue(async () => {
      const planned = planRegisterPrincipal(this.projection, actor, input);
      const toCommit: AppendBridgeEventInput[] = [...planned.events];
      if (computedPasswordHash) {
        toCommit.push({
          type: 'principal.password.set',
          actorId: actor.principalId,
          payload: {
            principalId: planned.principalId,
            passwordHash: computedPasswordHash
          }
        });
      }
      const events = await this.commitPlannedEvents(toCommit);
      return {
        principal: sanitizePrincipal(this.projection.principals[planned.principalId]!),
        events
      };
    });
  }

  public async updatePrincipal(
    actor: AuthenticatedPrincipal,
    principalId: string,
    input: unknown
  ) {
    const computedPasswordHash = await this.resolveOptionalPasswordHash(input);
    return this.commandQueue.enqueue(async () => {
      const planned = planUpdatePrincipal(this.projection, actor, principalId, input);
      const toCommit: AppendBridgeEventInput[] = [...planned];
      if (computedPasswordHash) {
        toCommit.push(
          ...planUpdatePrincipalHash(this.projection, actor, principalId, computedPasswordHash)
        );
      }
      const events = await this.commitPlannedEvents(toCommit);
      return {
        principal: sanitizePrincipal(this.projection.principals[principalId]!),
        events
      };
    });
  }

  public async setPrincipalPassword(
    actor: AuthenticatedPrincipal,
    principalId: string,
    password: string
  ) {
    if (typeof password !== 'string' || password.length < MIN_LOCAL_PASSWORD_LENGTH) {
      throw new BridgeError(
        400,
        'PASSWORD_TOO_SHORT',
        `Password must be at least ${MIN_LOCAL_PASSWORD_LENGTH} characters.`
      );
    }
    if (password.length > MAX_LOCAL_PASSWORD_LENGTH) {
      throw new BridgeError(
        400,
        'PASSWORD_TOO_LONG',
        `Password must not exceed ${MAX_LOCAL_PASSWORD_LENGTH} characters.`
      );
    }
    const passwordHash = await hashPassword(password);
    return this.setPrincipalPasswordHash(actor, principalId, passwordHash);
  }

  public async setPrincipalPasswordHash(
    actor: AuthenticatedPrincipal,
    principalId: string,
    passwordHash: string
  ) {
    return this.commandQueue.enqueue(async () => {
      const planned = planUpdatePrincipalHash(this.projection, actor, principalId, passwordHash);
      const events = await this.commitPlannedEvents(planned);
      return {
        principal: sanitizePrincipal(this.projection.principals[principalId]!),
        events
      };
    });
  }

  public async registerDeviceKey(
    actor: AuthenticatedPrincipal,
    input: unknown
  ): Promise<{
    deviceKey: Omit<DeviceKeyRecord, 'keyHash'>;
    rawDeviceKey?: string;
    events: BridgeEvent[];
  }> {
    return this.commandQueue.enqueue(async () => {
      const planned = planRegisterDeviceKey(this.projection, actor, input);
      const events = await this.commitPlannedEvents(planned.events);
      const stored = this.projection.deviceKeys[planned.keyId]!;
      const { keyHash: _redacted, ...deviceKey } = stored;
      return {
        deviceKey,
        ...(planned.rawDeviceKey ? { rawDeviceKey: planned.rawDeviceKey } : {}),
        events
      };
    });
  }

  public async revokeDeviceKey(actor: AuthenticatedPrincipal, keyId: string) {
    return this.commandQueue.enqueue(async () => {
      const planned = planRevokeDeviceKey(this.projection, actor, keyId);
      const events = await this.commitPlannedEvents(planned);
      return {
        keyId,
        revoked: true,
        events
      };
    });
  }

  /**
   * Idempotently bootstraps a local admin account with a password when configured via
   * setup/env (`BRIDGE_ADMIN_EMAIL` + `BRIDGE_ADMIN_PASSWORD` / `BRIDGE_ADMIN_PASSWORD_HASH`).
   * Never overwrites an already-configured password on restart.
   */
  public async bootstrapLocalAdmin(options: {
    adminEmail: string;
    displayName?: string;
    password?: string;
    passwordHash?: string;
  }): Promise<{ bootstrapped: boolean; principal: SanitizedPrincipalRecord; events: BridgeEvent[] }> {
    const email = options.adminEmail.trim().toLowerCase();
    if (!email || !email.includes('@')) {
      throw new BridgeError(400, 'INVALID_ADMIN_EMAIL', 'Admin email must be a valid email address.');
    }

    let computedHash: string | undefined;
    if (options.passwordHash && options.passwordHash.trim().length > 0) {
      const h = options.passwordHash.trim();
      if (!isPasswordHash(h)) {
        throw new BridgeError(400, 'INVALID_PASSWORD_HASH', 'Configured adminPasswordHash is not a valid scrypt hash.');
      }
      computedHash = h;
    } else if (options.password && options.password.length > 0) {
      if (options.password.length < MIN_LOCAL_PASSWORD_LENGTH) {
        throw new BridgeError(
          400,
          'PASSWORD_TOO_SHORT',
          `Admin password must be at least ${MIN_LOCAL_PASSWORD_LENGTH} characters.`
        );
      }
      computedHash = await hashPassword(options.password);
    }

    return this.commandQueue.enqueue(async () => {
      const existing =
        this.projection.findActivePrincipalByEmail(email) ??
        this.projection.principals[`user:${email}`];
      const principalId = existing && existing.status !== 'deleted' ? existing.principalId : `user:${email}`;
      const displayName =
        options.displayName?.trim() ||
        existing?.displayName ||
        email.split('@')[0] ||
        email;

      const toCommit: AppendBridgeEventInput[] = [];
      if (!existing || existing.status === 'deleted') {
        toCommit.push({
          type: 'principal.registered',
          actorId: 'system:admin',
          payload: {
            principalId,
            displayName,
            kind: 'human',
            email,
            isAdmin: true
          }
        });
      } else if (existing.isAdmin !== true) {
        toCommit.push({
          type: 'principal.updated',
          actorId: 'system:admin',
          payload: {
            principalId,
            isAdmin: true
          }
        });
      }

      const alreadyHasPassword = Boolean(
        existing &&
          existing.status !== 'deleted' &&
          existing.passwordHash &&
          isPasswordHash(existing.passwordHash)
      );
      if (computedHash && !alreadyHasPassword) {
        toCommit.push({
          type: 'principal.password.set',
          actorId: 'system:admin',
          payload: {
            principalId,
            passwordHash: computedHash
          }
        });
      }

      const events = await this.commitPlannedEvents(toCommit);
      return {
        bootstrapped: toCommit.length > 0,
        principal: sanitizePrincipal(this.projection.principals[principalId]!),
        events
      };
    });
  }

  public async deletePrincipal(actor: AuthenticatedPrincipal, principalId: string) {
    return this.commandQueue.enqueue(async () => {
      const planned = planDeletePrincipal(this.projection, actor, principalId);
      const events = await this.commitPlannedEvents(planned);
      return {
        principalId,
        deleted: true,
        events
      };
    });
  }

  public async issueApiToken(actor: AuthenticatedPrincipal, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const planned = planPrincipalGrant(this.projection, actor, input);
      const events = await this.commitPlannedEvents(planned.events);
      return {
        tokenId: planned.tokenId,
        prefix: planned.prefix,
        rawToken: planned.rawToken,
        events
      };
    });
  }

  public async revokeApiToken(actor: AuthenticatedPrincipal, grantId: string) {
    return this.commandQueue.enqueue(async () => {
      const planned = planPrincipalGrantRevocation(this.projection, actor, grantId);
      const events = await this.commitPlannedEvents(planned.events);
      return {
        tokenId: grantId,
        revoked: true,
        events
      };
    });
  }

  public async createTenant(actor: AuthenticatedPrincipal, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const planned = planCreateTenant(this.projection, actor, input);
      const events = await this.commitPlannedEvents(planned.events);
      return {
        tenant: this.projection.tenants[planned.tenantId]!,
        archivedGroup: this.projection.groups[planned.archivedGroupId]!,
        events
      };
    });
  }

  public async updateTenant(actor: AuthenticatedPrincipal, tenantId: string, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const planned = planUpdateTenant(this.projection, actor, tenantId, input);
      const events = await this.commitPlannedEvents(planned);
      return { tenant: this.projection.tenants[tenantId]!, events };
    });
  }

  public async archiveTenant(actor: AuthenticatedPrincipal, tenantId: string) {
    return this.commandQueue.enqueue(async () => {
      const planned = planArchiveTenant(this.projection, actor, tenantId);
      const events = await this.commitPlannedEvents(planned, {
        coalesceSseToFinalEvent: true
      });
      return { tenant: this.projection.tenants[tenantId]!, events };
    });
  }

  public async mergeTenant(actor: AuthenticatedPrincipal, sourceTenantId: string, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const sourceStreamEventsByRepo = new Map<string, BridgeEvent[]>();
      const sourceRepoIds = new Set(
        Object.values(this.projection.repos)
          .filter((r) => r.tenantId === sourceTenantId && r.status === 'active')
          .map((r) => r.repoId)
      );
      if (sourceRepoIds.size > 0) {
        for await (const ev of this.store.streamEvents(1)) {
          if (ev.type === 'stream.event.ingested' && ev.repoId && sourceRepoIds.has(ev.repoId)) {
            let list = sourceStreamEventsByRepo.get(ev.repoId);
            if (!list) {
              list = [];
              sourceStreamEventsByRepo.set(ev.repoId, list);
            }
            list.push(ev);
          }
        }
      }
      const planned = planMergeTenant(
        this.projection,
        actor,
        sourceTenantId,
        input,
        sourceStreamEventsByRepo
      );
      const events = await this.commitPlannedEvents(planned.events, {
        coalesceSseToFinalEvent: true
      });
      return {
        sourceTenantId: planned.sourceTenantId,
        targetTenantId: planned.targetTenantId,
        groupsMerged: planned.groupsMerged,
        groupsCreated: planned.groupsCreated,
        reposMerged: planned.reposMerged,
        reposMigrated: planned.reposMigrated,
        mergedEventsCount: planned.mergedEventsCount,
        duplicateEventsSkipped: planned.duplicateEventsSkipped,
        tenant: this.projection.tenants[planned.targetTenantId]!,
        events
      };
    });
  }

  public async grantTenantRole(
    actor: AuthenticatedPrincipal,
    tenantId: string,
    principalId: string,
    role: TenantRole
  ) {
    return this.commandQueue.enqueue(async () => {
      const planned = planGrantTenantRole(this.projection, actor, tenantId, principalId, role);
      const events = await this.commitPlannedEvents(planned);
      return { tenant: this.projection.tenants[tenantId]!, events };
    });
  }

  public async revokeTenantRole(
    actor: AuthenticatedPrincipal,
    tenantId: string,
    principalId: string
  ) {
    return this.commandQueue.enqueue(async () => {
      const planned = planRevokeTenantRole(this.projection, actor, tenantId, principalId);
      const events = await this.commitPlannedEvents(planned);
      return { tenant: this.projection.tenants[tenantId]!, events };
    });
  }

  public async createGroup(actor: AuthenticatedPrincipal, tenantId: string, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const planned = planCreateGroup(this.projection, actor, tenantId, input);
      const events = await this.commitPlannedEvents(planned.events);
      return { group: this.projection.groups[planned.groupId]!, events };
    });
  }

  public async updateGroup(actor: AuthenticatedPrincipal, groupId: string, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const planned = planUpdateGroup(this.projection, actor, groupId, input);
      const events = await this.commitPlannedEvents(planned);
      return { group: this.projection.groups[groupId]!, events };
    });
  }

  public async archiveGroup(actor: AuthenticatedPrincipal, groupId: string) {
    return this.commandQueue.enqueue(async () => {
      const planned = planArchiveGroup(this.projection, actor, groupId);
      const events = await this.commitPlannedEvents(planned);
      return { group: this.projection.groups[groupId]!, events };
    });
  }

  public async grantGroupRole(
    actor: AuthenticatedPrincipal,
    groupId: string,
    principalId: string,
    role: GroupRole
  ) {
    return this.commandQueue.enqueue(async () => {
      const planned = planGrantGroupRole(this.projection, actor, groupId, principalId, role);
      const events = await this.commitPlannedEvents(planned);
      return { group: this.projection.groups[groupId]!, events };
    });
  }

  public async revokeGroupRole(
    actor: AuthenticatedPrincipal,
    groupId: string,
    principalId: string
  ) {
    return this.commandQueue.enqueue(async () => {
      const planned = planRevokeGroupRole(this.projection, actor, groupId, principalId);
      const events = await this.commitPlannedEvents(planned);
      return { group: this.projection.groups[groupId]!, events };
    });
  }

  public async registerRepo(actor: AuthenticatedPrincipal, groupId: string, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const planned = planRegisterRepo(this.projection, actor, groupId, input);
      const events = await this.commitPlannedEvents(planned.events);
      return {
        repo: this.projection.buildRepoStreamView(actor, planned.repoId)!,
        events
      };
    });
  }

  public async updateRepo(actor: AuthenticatedPrincipal, repoId: string, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const planned = planUpdateRepo(this.projection, actor, repoId, input);
      const events = await this.commitPlannedEvents(planned);
      return {
        repo: this.projection.buildRepoStreamView(actor, repoId)!,
        events
      };
    });
  }

  public async moveRepo(actor: AuthenticatedPrincipal, repoId: string, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const planned = planMoveRepo(this.projection, actor, repoId, input);
      const events = await this.commitPlannedEvents(planned);
      return {
        repo: this.projection.buildRepoStreamView(actor, repoId)!,
        events
      };
    });
  }

  public async mergeRepo(actor: AuthenticatedPrincipal, sourceRepoId: string, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const sourceStreamEvents: BridgeEvent[] = [];
      if (this.projection.repos[sourceRepoId]) {
        for await (const ev of this.store.streamEvents(1)) {
          if (ev.type === 'stream.event.ingested' && ev.repoId === sourceRepoId) {
            sourceStreamEvents.push(ev);
          }
        }
      }
      const planned = planMergeRepo(
        this.projection,
        actor,
        sourceRepoId,
        input,
        sourceStreamEvents
      );
      const events = await this.commitPlannedEvents(planned.events, {
        coalesceSseToFinalEvent: true
      });
      return {
        sourceRepoId: planned.sourceRepoId,
        targetRepoId: planned.targetRepoId,
        mergedEventsCount: planned.mergedEventsCount,
        duplicateEventsSkipped: planned.duplicateEventsSkipped,
        repo: this.projection.buildRepoStreamView(actor, planned.targetRepoId)!,
        events
      };
    });
  }

  public async transferRepoOwnership(
    actor: AuthenticatedPrincipal,
    repoId: string,
    input: unknown
  ) {
    return this.commandQueue.enqueue(async () => {
      const planned = planTransferRepoOwnership(this.projection, actor, repoId, input);
      const events = await this.commitPlannedEvents(planned);
      return {
        repo: this.projection.buildRepoStreamView(actor, repoId),
        events
      };
    });
  }

  public async archiveRepo(actor: AuthenticatedPrincipal, repoId: string) {
    return this.commandQueue.enqueue(async () => {
      const planned = planArchiveRepo(this.projection, actor, repoId);
      const events = await this.commitPlannedEvents(planned);
      return { repoId, archived: true, events };
    });
  }

  public async grantRepoRole(
    actor: AuthenticatedPrincipal,
    repoId: string,
    principalId: string,
    role: RepoRole
  ) {
    return this.commandQueue.enqueue(async () => {
      const planned = planGrantRepoRole(this.projection, actor, repoId, principalId, role);
      const events = await this.commitPlannedEvents(planned);
      return {
        repo: this.projection.buildRepoStreamView(actor, repoId)!,
        events
      };
    });
  }

  public async revokeRepoRole(
    actor: AuthenticatedPrincipal,
    repoId: string,
    principalId: string
  ) {
    return this.commandQueue.enqueue(async () => {
      const planned = planRevokeRepoRole(this.projection, actor, repoId, principalId);
      const events = await this.commitPlannedEvents(planned);
      return {
        repo: this.projection.buildRepoStreamView(actor, repoId)!,
        events
      };
    });
  }

  public async ingestStreamEvents(actor: AuthenticatedPrincipal, repoId: string, input: unknown) {
    return this.commandQueue.enqueue(async () => {
      const planned = planIngestStreamEvents(this.projection, actor, repoId, input);
      const events = await this.commitPlannedEvents(planned.events);
      return {
        repoId,
        acceptedCount: planned.acceptedCount,
        duplicateCount: planned.duplicateCount,
        metrics: this.projection.computeLiveMetrics(repoId),
        events
      };
    });
  }

  // ---- Non-blocking Queries ----

  public getAggregatedView(
    actor: AuthenticatedPrincipal,
    options: {
      groupBy: AggregationGroupBy;
      tenantId?: string;
      groupId?: string;
      ownerId?: string;
      repoId?: string;
      search?: string;
      includeArchived?: boolean;
      compact?: boolean;
    }
  ): AggregatedView {
    return this.projection.buildAggregatedView(actor, options);
  }

  public getRepoView(actor: AuthenticatedPrincipal, repoId: string): RepoStreamSummaryView {
    const view = this.projection.buildRepoStreamView(actor, repoId);
    if (!view) {
      if (this.projection.repos[repoId]) {
        throw new BridgeError(403, 'FORBIDDEN', 'You do not have read access to this repository.');
      }
      throw new BridgeError(404, 'REPO_NOT_FOUND', `Repository "${repoId}" not found.`);
    }
    return view;
  }

  public async queryRepoStreamEvents(
    actor: AuthenticatedPrincipal,
    repoId: string,
    options: { sinceSeq?: number; type?: string; harness?: string; limit?: number } = {}
  ): Promise<BridgeEvent[]> {
    if (!this.projection.repos[repoId]) {
      throw new BridgeError(404, 'REPO_NOT_FOUND', `Repository "${repoId}" not found.`);
    }
    if (!canReadRepo(this.projection, actor, repoId)) {
      throw new BridgeError(403, 'FORBIDDEN', 'You do not have read access to this repository.');
    }

    const out: BridgeEvent[] = [];
    for await (const ev of this.store.streamEvents(1)) {
      if (ev.type !== 'stream.event.ingested' || ev.repoId !== repoId) continue;
      const sourceSeq = Number(ev.payload.sourceSeq ?? 0);
      if (options.sinceSeq !== undefined && sourceSeq < options.sinceSeq) continue;
      if (options.type && ev.payload.sourceType !== options.type) continue;
      if (options.harness && ev.payload.harness !== options.harness) continue;
      out.push(ev);
    }

    const limit = Math.min(500, Math.max(1, options.limit ?? 100));
    return out.slice(-limit);
  }

  public async queryAuditEvents(
    actor: AuthenticatedPrincipal,
    options: {
      sinceSeq?: number;
      tenantId?: string;
      groupId?: string;
      repoId?: string;
      type?: string;
      limit?: number;
    } = {}
  ): Promise<BridgeEvent[]> {
    const out: BridgeEvent[] = [];
    for await (const ev of this.store.streamEvents(options.sinceSeq ?? 1)) {
      if (!canReadBridgeEvent(this.projection, actor, ev)) continue;
      if (options.tenantId && ev.tenantId !== options.tenantId) continue;
      if (options.groupId && ev.groupId !== options.groupId) continue;
      if (options.repoId && ev.repoId !== options.repoId) continue;
      if (options.type && ev.type !== options.type) continue;
      out.push(ev);
    }
    const limit = Math.min(500, Math.max(1, options.limit ?? 100));
    return out.slice(-limit);
  }
}
