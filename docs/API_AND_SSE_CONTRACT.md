# Number One Bridge — REST & SSE API Contract (`bridge-main-viewer` & VectorUX-Ready)

Number One Bridge listens on **port `8080`** by default, serving **`bridge-main-viewer`** at `/` (and `/bridge-main-viewer`) alongside its event-sourced API/SSE engine.
Start the server with `--api-only` (or `BRIDGE_SERVE_UI=false`) and `--cors-origin https://your-viewer-origin` to host **`bridge-main-viewer`** or **VectorUX** externally against this contract.

## Authentication

All `/api/v1/*` endpoints except `/api/v1/health*` (and `/api/v1/metrics` when `BRIDGE_METRICS_PUBLIC=true`) require authentication:
- **REST**: `Authorization: Bearer <token>`
- **SSE (`EventSource`)**: `?token=<token>` query parameter (since browser `EventSource` cannot send custom headers) or `Authorization: Bearer <token>` from CLI/proxy clients (`bridge-main-viewer`)
- **Dev/Demo mode only** (`--dev-auth` or `--demo`): `X-Bridge-Principal: user:raul` header or `?principal=user:raul` query parameter.

## Server-Sent Events (`GET /api/v1/sse`)

### Query Parameters
- `groupBy`: `tenant` (default) | `group` | `owner`
- `tenantId`: optional filter to a single Tenant
- `groupId`: optional filter to a single Category (Group)
- `ownerId`: optional filter to a single Owner
- `repoId`: optional filter to a single Repo Stream
- `lastEventId`: optional cursor (alternative to `Last-Event-ID` HTTP header)
- `historyMode`: `recent` (default) | `window` — when `window`, asynchronously streams RBAC-filtered historical `stream.event.ingested` events across the requested time range over SSE (zero REST read-polling)
- `since`: optional epoch milliseconds or ISO-8601 timestamp lower bound for `historyMode=window` (`0` = Beginning of time)
- `until`: optional epoch milliseconds or ISO-8601 timestamp upper bound for `historyMode=window` (omit for live)
- `maxHistoryEvents`: optional upper bound on streamed historical events (`1..20000`, default `5000`)

### Event Types

| SSE `event:` Name | Payload Shape | Description |
|---|---|---|
| `snapshot` | `{ bridgeSeq, bridgeHash, actor, aggregated, tenants, groups, principals, recentAuditEvents, journalBounds, server }` | Initial hydrated authorized view (including visible principals, in-memory audit trail, `journalBounds: { earliestEventAt, latestEventAt, totalStreamEvents }`, projected `agents[]`/`taskStreams[]` per stream, and runtime metadata) delivered immediately on connect. |
| `history.batch` | `{ batchIndex, events, sinceMs, untilMs }` | Chunked (non-blocking, RBAC-isolated) historical `IngestedStreamEventView[]` frames streamed after `snapshot` when `historyMode=window`. |
| `history.complete` | `{ sinceMs, untilMs, deliveredCount, totalMatched, truncated, journalBounds, auditEvents }` | Signals completion of historical journal replay for the active time range, including window-matched audit entries and updated `journalBounds`. |
| `stream.growth` | `{ bridgeSeq, bridgeEventId, bridgeHash, actorId, timestamp, repoId, repoName, tenantId, tenantName, groupId, groupName, ownerId, ownerDisplayName, streamEvent, metrics, activeAgent?, activeTaskStream? }` | Emitted in real time whenever a Number One event is ingested into an authorized stream, including structured `agent`, `taskStream`, and `enrichment` lineage when present. |
| `topology.changed` | `{ bridgeSeq, bridgeEventId, bridgeHash, timestamp, type, actorId, tenantId?, groupId?, repoId?, ownerId?, payload, snapshot }` | Emitted on Tenant/Category (Group)/Repo (`repo.moved`, `repo.merged`, `repo.archived` included)/RBAC mutations with an updated authorized snapshot. |
| `resync` | Same as `snapshot` | Emitted when a slow consumer overflows its backpressure queue (on drain), when the connected principal's permissions change, or when a stream moves or merges out of the principal's authorized scope/filter. |
| `runtime.status` | `{ ts, bridgeSeq, bridgeHash, simulatorAvailable, simulatorRunning, activeClients, totalFramesSent, totalDroppedFrames, writeQueueDepth, eventLoopLagMs }` | Emitted immediately when runtime feed controls (such as demo simulator start/stop) change state. |
| `integrity.verified` | `JournalIntegrityReport` | Emitted to the requesting principal and System Admins when cryptographic SHA-256 chain verification finishes. |
| `heartbeat` | `{ ts, bridgeSeq, bridgeHash, activeClients, totalFramesSent, totalDroppedFrames, writeQueueDepth, simulatorRunning, eventLoopLagMs }` | Keep-alive telemetry emitted every `BRIDGE_SSE_HEARTBEAT_MS` (default `15000`, `5000` in `--demo`). |

## REST Endpoints (`/api/v1`)

### Health, Probes, Metrics & Identity
- `GET /api/v1/health` — Full service health, `viewer: "bridge-main-viewer"`, `platform`, `version`, `listenPort`, journal head, SSE stats, event-loop lag, `capabilities: { repoMove, repoMerge, repoDelete, categoryManagement, sseHistoryWindow, subtasks }`, feature flags (`503` while draining).
- `GET /api/v1/health/live` — Fast liveness probe (`200` alive, `503` draining).
- `GET /api/v1/health/ready` — Readiness probe for ALB / ECS / Cloud Foundry / Kubernetes / HAProxy (`200` ready, `503` starting or draining).
- `GET /api/v1/health/startup` — Startup probe (`200` ready, `503` booting).
- `GET /api/v1/metrics` — Prometheus / OpenMetrics text exposition (authenticated by default; public when `--metrics-public` / `BRIDGE_METRICS_PUBLIC=true`).
- `GET /viewer-config.js` — Runtime `window.__BRIDGE_MAIN_VIEWER_CONFIG__` script injected into `bridge-main-viewer` (respects `--base-path`).
- `GET /api/v1/me` — Active authenticated principal and visible scope counts.
- `GET /api/v1/principals` / `POST /api/v1/principals` — List or register principals.
- `POST /api/v1/tokens` — Issue an event-sourced SHA-256-hashed bearer API token (`n1b_...`, raw value returned once).

### Multi-Dimensional Aggregations
- `GET /api/v1/aggregations?groupBy=tenant|group|owner&tenantId=&groupId=&ownerId=&repoId=&search=`
  Returns `AggregatedView` with `totals` (including `activeAgentsCount`, `activeTasksCount`, `totalTasksCount`, `subprocessesCount`) and `buckets[]` (for `groupBy=tenant`, each bucket also includes nested `subgroups[]`). Each stream summary includes bounded `agents[]` and parent-child `taskStreams[]` lineage.

### Tenants
- `GET /api/v1/tenants`
- `POST /api/v1/tenants` — `{ slug, name, description?, ownerId? }`
- `GET /api/v1/tenants/:tenantId`
- `PATCH /api/v1/tenants/:tenantId` — `{ name?, description? }`
- `DELETE /api/v1/tenants/:tenantId` — Archives tenant (`tenant.archived`)
- `PUT /api/v1/tenants/:tenantId/members/:principalId` — `{ role: "owner" | "member" }`
- `DELETE /api/v1/tenants/:tenantId/members/:principalId`

### Categories / Groups (within a Tenant)
- `GET /api/v1/tenants/:tenantId/groups`
- `POST /api/v1/tenants/:tenantId/groups` — `{ slug, name, description?, ownerId? }`
- `GET /api/v1/groups`
- `GET /api/v1/groups/:groupId`
- `PATCH /api/v1/groups/:groupId` — `{ name?, description? }`
- `DELETE /api/v1/groups/:groupId` — Archives empty category/group (`group.archived`); returns `409 GROUP_NOT_EMPTY` if active streams remain (move streams first via `POST /api/v1/repos/:repoId/move`)
- `PUT /api/v1/groups/:groupId/members/:principalId` — `{ role: "group_owner" | "collaborator" | "reader" }`
- `DELETE /api/v1/groups/:groupId/members/:principalId`

### Repositories & Number One Streams (within a Category / Group)
- `GET /api/v1/repos?tenantId=&groupId=&ownerId=&includeArchived=false` — Lists active authorized streams by default (pass `includeArchived=true` to include deleted/merged streams).
- `GET /api/v1/groups/:groupId/repos`
- `POST /api/v1/groups/:groupId/repos` — `{ slug, name, description?, ownerId?, remoteUrl?, workspaceId?, defaultBranch?, tags? }`; enforces `(groupId, slug)` uniqueness (`409 REPO_SLUG_EXISTS`) and active tenant-wide `workspaceId` uniqueness (`409 REPO_WORKSPACE_EXISTS`) to prevent duplicate streams.
- `GET /api/v1/repos/:repoId`
- `PATCH /api/v1/repos/:repoId`
- `POST /api/v1/repos/:repoId/move` — `{ targetGroupId }` — Event-sourced same-tenant category reassignment (`repo.moved`); requires manage permission on the repo and register permission in `targetGroupId`.
- `POST /api/v1/repos/:repoId/merge` — `{ targetRepoId }` — Event-sourced same-tenant stream merge (`repo.merged`). Atomically copies all non-duplicate `stream.event.ingested` events from source to target preserving original timestamps, deduplicates by `sourceEventId`, merges tags and missing `workspaceId`/`remoteUrl` metadata onto target, and archives source (`mergedIntoRepoId = targetRepoId`). Requires `canManageRepo` on both source and target.
- `DELETE /api/v1/repos/:repoId` — Event-sourced stream delete/archive (`repo.archived`), removing the stream from active views and aggregations while preserving immutable audit history.
- `POST /api/v1/repos/:repoId/transfer-ownership` — `{ newOwnerId, previousOwnerRole?: "owner" | "reader" | "none" }`
- `PUT /api/v1/repos/:repoId/members/:principalId` — `{ role: "owner" | "reader" }`
- `DELETE /api/v1/repos/:repoId/members/:principalId`

### Stream Ingestion & Query
- `POST /api/v1/repos/:repoId/streams/events` (`202 Accepted`; returns `409 REPO_MERGED` or `409 REPO_ARCHIVED` when ingesting into an archived or merged stream so sync clients can re-resolve the active stream)
  Accepts either:
  - A canonical `@shadow-software-platform/numberone` v1 `StreamEvent` (preserving bounded `payload.agent`, `payload.taskStream`, `payload.enrichment`, `command`, `pid`, `exitCode`, `durationMs` for live subtask/subprocess lineage projection, as well as `chat.turn` prompt traces carrying `{ promptId, input, inference, output, model?, latencyMs? }` in `payload`)
  - A batch `{ events: StreamEvent[] }` (up to 500 per request; idempotent by `sourceEventId`)
  - A lightweight `{ type, summary?, input?, inference?, thinking?, output?, model?, latencyMs?, promptId?, harness?, actor?, tags?, affectedPaths?, causationId?, correlationId?, payload? }` event
  - Extracted `promptTrace` (`{ promptId?, input?, inference?, output?, model?, latencyMs? }`) is secret-redacted, persisted in the Bridge journal, projected onto `IngestedStreamEventView.promptTrace`, fanned out over SSE `snapshot`/`stream.growth`/`history.batch`, and rendered in the `bridge-main-viewer` Stream Inspector.
- `GET /api/v1/repos/:repoId/streams/events?sinceSeq=&type=&harness=&limit=`

### Audit Journal & Cryptographic Integrity
- `GET /api/v1/events?sinceSeq=&tenantId=&groupId=&repoId=&type=&limit=`
- `POST /api/v1/integrity/verify` — Runs async streaming SHA-256 chain verification across all segments.
- `POST /api/v1/projections/rebuild` — Triggers deterministic cold replay from journal (System Admin).
