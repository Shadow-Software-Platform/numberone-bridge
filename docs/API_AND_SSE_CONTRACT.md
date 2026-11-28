# Number One Bridge — REST & SSE API Contract (VectorUX-Ready)

Number One Bridge cleanly separates its event-sourced API/SSE engine from the bundled UI (`ui/`).
Start the server with `--api-only` (or `BRIDGE_SERVE_UI=false`) and `--cors-origin https://your-vectorux-origin` to mount **VectorUX** directly against this contract.

## Authentication

All `/api/v1/*` endpoints except `/api/v1/health` require authentication:
- **REST**: `Authorization: Bearer <token>`
- **SSE (`EventSource`)**: `?token=<token>` query parameter (since browser `EventSource` cannot send custom headers)
- **Dev/Demo mode only** (`--dev-auth` or `--demo`): `X-Bridge-Principal: user:raul` header or `?principal=user:raul` query parameter.

## Server-Sent Events (`GET /api/v1/sse`)

### Query Parameters
- `groupBy`: `tenant` (default) | `group` | `owner`
- `tenantId`: optional filter to a single Tenant
- `groupId`: optional filter to a single Group
- `ownerId`: optional filter to a single Owner
- `repoId`: optional filter to a single Repo Stream
- `lastEventId`: optional cursor (alternative to `Last-Event-ID` HTTP header)

### Event Types

| SSE `event:` Name | Payload Shape | Description |
|---|---|---|
| `snapshot` | `{ bridgeSeq, bridgeHash, actor, aggregated, tenants, groups, principals, recentAuditEvents, server }` | Initial hydrated authorized view (including visible principals, in-memory audit trail, and runtime metadata) delivered immediately on connect. |
| `stream.growth` | `{ bridgeSeq, bridgeEventId, bridgeHash, actorId, timestamp, repoId, repoName, tenantId, tenantName, groupId, groupName, ownerId, ownerDisplayName, streamEvent, metrics }` | Emitted in real time whenever a Number One event is ingested into an authorized stream. |
| `topology.changed` | `{ bridgeSeq, bridgeEventId, bridgeHash, timestamp, type, actorId, tenantId?, groupId?, repoId?, ownerId?, payload, snapshot }` | Emitted on Tenant/Group/Repo/RBAC mutations with an updated authorized snapshot. |
| `resync` | Same as `snapshot` | Emitted when a slow consumer overflows its backpressure queue (on drain) or when the connected principal's own permissions change. |
| `runtime.status` | `{ ts, bridgeSeq, bridgeHash, simulatorAvailable, simulatorRunning, activeClients, totalFramesSent, totalDroppedFrames, writeQueueDepth, eventLoopLagMs }` | Emitted immediately when runtime feed controls (such as demo simulator start/stop) change state. |
| `integrity.verified` | `JournalIntegrityReport` | Emitted to the requesting principal and System Admins when cryptographic SHA-256 chain verification finishes. |
| `heartbeat` | `{ ts, bridgeSeq, bridgeHash, activeClients, totalFramesSent, totalDroppedFrames, writeQueueDepth, simulatorRunning, eventLoopLagMs }` | Keep-alive telemetry emitted every `BRIDGE_SSE_HEARTBEAT_MS` (default `15000`, `5000` in `--demo`). |

## REST Endpoints (`/api/v1`)

### Health & Identity
- `GET /api/v1/health` — Liveness, journal head, SSE stats, event-loop lag, feature flags.
- `GET /api/v1/me` — Active authenticated principal and visible scope counts.
- `GET /api/v1/principals` / `POST /api/v1/principals` — List or register principals.
- `POST /api/v1/tokens` — Issue an event-sourced SHA-256-hashed bearer API token (`n1b_...`, raw value returned once).

### Multi-Dimensional Aggregations
- `GET /api/v1/aggregations?groupBy=tenant|group|owner&tenantId=&groupId=&ownerId=&repoId=&search=`
  Returns `AggregatedView` with `totals` and `buckets[]` (for `groupBy=tenant`, each bucket also includes nested `subgroups[]`).

### Tenants
- `GET /api/v1/tenants`
- `POST /api/v1/tenants` — `{ slug, name, description?, ownerId? }`
- `GET /api/v1/tenants/:tenantId`
- `PATCH /api/v1/tenants/:tenantId` — `{ name?, description? }`
- `DELETE /api/v1/tenants/:tenantId` — Archives tenant (`tenant.archived`)
- `PUT /api/v1/tenants/:tenantId/members/:principalId` — `{ role: "owner" | "member" }`
- `DELETE /api/v1/tenants/:tenantId/members/:principalId`

### Groups (within a Tenant)
- `GET /api/v1/tenants/:tenantId/groups`
- `POST /api/v1/tenants/:tenantId/groups` — `{ slug, name, description?, ownerId? }`
- `GET /api/v1/groups`
- `GET /api/v1/groups/:groupId`
- `PATCH /api/v1/groups/:groupId` — `{ name?, description? }`
- `DELETE /api/v1/groups/:groupId` — Archives group (`group.archived`)
- `PUT /api/v1/groups/:groupId/members/:principalId` — `{ role: "group_owner" | "collaborator" | "reader" }`
- `DELETE /api/v1/groups/:groupId/members/:principalId`

### Repositories & Number One Streams (within a Group)
- `GET /api/v1/repos`
- `GET /api/v1/groups/:groupId/repos`
- `POST /api/v1/groups/:groupId/repos` — `{ slug, name, description?, ownerId?, remoteUrl?, workspaceId?, defaultBranch?, tags? }`
- `GET /api/v1/repos/:repoId`
- `PATCH /api/v1/repos/:repoId`
- `DELETE /api/v1/repos/:repoId` — Archives repo (`repo.archived`)
- `POST /api/v1/repos/:repoId/transfer-ownership` — `{ newOwnerId, previousOwnerRole?: "owner" | "reader" | "none" }`
- `PUT /api/v1/repos/:repoId/members/:principalId` — `{ role: "owner" | "reader" }`
- `DELETE /api/v1/repos/:repoId/members/:principalId`

### Stream Ingestion & Query
- `POST /api/v1/repos/:repoId/streams/events` (`202 Accepted`)
  Accepts either:
  - A canonical `@shadow-software-platform/numberone` v1 `StreamEvent`
  - A batch `{ events: StreamEvent[] }` (up to 500 per request; idempotent by `sourceEventId`)
  - A lightweight `{ type, summary, harness?, actor?, tags?, affectedPaths?, payload? }` event
- `GET /api/v1/repos/:repoId/streams/events?sinceSeq=&type=&harness=&limit=`

### Audit Journal & Cryptographic Integrity
- `GET /api/v1/events?sinceSeq=&tenantId=&groupId=&repoId=&type=&limit=`
- `POST /api/v1/integrity/verify` — Runs async streaming SHA-256 chain verification across all segments.
- `POST /api/v1/projections/rebuild` — Triggers deterministic cold replay from journal (System Admin).
