# Number One Bridge — REST & SSE API Contract (`bridge-main-viewer` & VectorUX-Ready)

Number One Bridge listens on **port `8080`** by default, serving **`bridge-main-viewer`** at `/` (and `/bridge-main-viewer`) alongside its event-sourced API/SSE engine.
Start the server with `--api-only` (or `BRIDGE_SERVE_UI=false`) and `--cors-origin https://your-viewer-origin` to host **`bridge-main-viewer`** or **VectorUX** externally against this contract.

## Authentication

All `/api/v1/*` endpoints except `/api/v1/health*`, `/api/v1/auth/*` (and `/api/v1/metrics` when `BRIDGE_METRICS_PUBLIC=true`) require authentication:
- **Local Email + Password & Device Security Key Session Cookie (Default — zero cloud required)**:
  - `GET /api/v1/auth/status` — Public capability inspection (`methods.localAuth`, optional `methods.googleOAuth`, `bearerToken`, `devHeaderAuth`) & current session identity.
  - `POST /api/v1/auth/local/setup` — One-time first-run local Admin setup (active ONLY while `needsSetup === true`; restricted to configured `BRIDGE_ADMIN_EMAIL` / `BRIDGE_ADMIN_EMAILS`, default `onimurasame@gmail.com`; returns `409 ALREADY_INITIALIZED` afterwards). Hashes password with async `scrypt` and sets `HttpOnly; SameSite=Lax` signed `n1b_local_session` cookie.
  - `POST /api/v1/auth/local/login` — Rate-limited `{ email, password }` login verified with `scrypt` + `timingSafeEqual`; issues `n1b_local_session` cookie (persisted across restarts via `<dataDir>/.local-session.key` mode `0600`).
  - `POST /api/v1/auth/device-key/challenge` — Issues a single-use 256-bit cryptographic challenge bound to an `HttpOnly` signed `n1b_dkey_chal` cookie for a registered `ecdsa_p256` device key (`{ keyId }`).
  - `POST /api/v1/auth/device-key/verify` — Rate-limited Device Security Key login accepting either `{ keyId, challenge, signature }` (WebCrypto ECDSA P-256 IEEE P1363 or DER signature) or `{ deviceKey }` (portable `n1b_dkey_...` key verified against SHA-256 hash); issues `n1b_local_session` cookie (`authMethod: "device_key"`).
  - `GET /api/v1/auth/device-keys` / `POST /api/v1/auth/device-keys` / `DELETE /api/v1/auth/device-keys/:keyId` — Authenticated Device Security Key management (`ecdsa_p256` SPKI public key or portable `secret_key`; `keyHash` is never returned; revoking a key immediately invalidates active device-key sessions).
  - `POST /api/v1/auth/local/password` — Authenticated password change (`{ newPassword, currentPassword?, principalId? }`).
  - `POST /api/v1/auth/logout` — Revokes local and/or Google OAuth session IDs server-side and clears `n1b_local_session`, `n1b_dkey_chal`, and `n1b_session`.
- **Optional Google OAuth 2.0 / OIDC Session Cookie** (enabled only when `BRIDGE_GOOGLE_CLIENT_ID` is set; `BRIDGE_GOOGLE_CLIENT_SECRET` is optional):
  - `GET /api/v1/auth/google/nonce` — Issues a single-use cryptographic `nonce` bound to an `HttpOnly` cookie for Client-ID-only Google Identity Services (GIS) sign-in.
  - `POST /api/v1/auth/google/id-token` — Verifies a Google GIS `RS256` `credential` ID token via Google JWKS + optional nonce cookie, enforces `email_verified === true` and allowlist/admin policy (`BRIDGE_ADMIN_EMAIL` / `BRIDGE_ADMIN_EMAILS`, default `onimurasame@gmail.com`, plus active users in Settings Maintenance), auto-registers the event-sourced principal, and sets the `HttpOnly; SameSite=Lax` signed `n1b_session` cookie (CSRF-protected).
  - `GET /api/v1/auth/google/login?returnTo=/` & `GET /api/v1/auth/google/callback` — Optional server-side Authorization Code + PKCE `S256` redirect flow (active when `BRIDGE_GOOGLE_CLIENT_SECRET` is also configured).
- **REST**: `Authorization: Bearer <token>`
- **SSE (`EventSource`)**: `n1b_local_session` / `n1b_session` HttpOnly cookie, `?token=<token>` query parameter, or `Authorization: Bearer <token>` from CLI/proxy clients (`bridge-main-viewer`)
- **Dev/Demo mode only** (`--dev-auth` or `--demo`): `X-Bridge-Principal: user:raul` header or `?principal=user:raul` query parameter.

## Wire Compression & Payload Scaling

Number One Bridge supports **end-to-end HTTP and SSE compression** (`src/core/compression.ts`) without blocking the Node.js event loop:
- **REST Responses**: Negotiates `Accept-Encoding` (`br`, `gzip`, `deflate`) in strictly linear `O(n)` time and compresses payloads `>= 512` bytes asynchronously on libuv threadpools (skipping compression if compressed output is not smaller, and emitting `Vary: Accept-Encoding`).
- **REST Ingestion Requests**: Accepts `Content-Encoding: gzip`, `deflate`, `br`, or `identity` (rejecting multi-encoding chains with `415 UNSUPPORTED_MEDIA_TYPE`). Enforces a **`16 MiB` wire ceiling** (`DEFAULT_MAX_WIRE_BODY_BYTES`) and **`32 MiB` decompressed ceiling** (`DEFAULT_MAX_DECOMPRESSED_BODY_BYTES`) to prevent decompression bombs while scaling cleanly to large batches (~`1.5 MB` adaptive batches from `n1 bridge push`).
- **Live SSE Streams (`GET /api/v1/sse`)**: Negotiates `gzip` or `deflate` streaming compression (`Z_BEST_SPEED`) and invokes `zlib.constants.Z_SYNC_FLUSH` after every emitted SSE frame for zero-buffering real-time delivery.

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
| `snapshot` | `{ bridgeSeq, bridgeHash, actor, aggregated, archivedStreams, tenants, groups, principals, deviceKeys, recentAuditEvents, journalBounds, server }` | Initial hydrated authorized view (including hidden `archivedStreams` from persistent `Archived` categories, sanitized active `principals` with `hasPassword`, visible active `deviceKeys` without `keyHash`, in-memory audit trail, `journalBounds`, projected `agents[]`/`taskStreams[]` per stream, and runtime metadata) delivered immediately on connect. |
| `history.batch` | `{ batchIndex, events, sinceMs, untilMs }` | Chunked (non-blocking, RBAC-isolated) historical `IngestedStreamEventView[]` frames streamed after `snapshot` when `historyMode=window`. |
| `history.complete` | `{ sinceMs, untilMs, deliveredCount, totalMatched, truncated, journalBounds, auditEvents }` | Signals completion of historical journal replay for the active time range, including window-matched audit entries and updated `journalBounds`. |
| `stream.growth` | `{ bridgeSeq, bridgeEventId, bridgeHash, actorId, timestamp, repoId, repoName, tenantId, tenantName, groupId, groupName, ownerId, ownerDisplayName, streamEvent, metrics, activeAgent?, activeTaskStream? }` | Emitted in real time whenever a Number One event is ingested into an authorized stream, including structured `agent`, `taskStream`, and `enrichment` lineage when present. |
| `topology.changed` | `{ bridgeSeq, bridgeEventId, bridgeHash, timestamp, type, actorId, tenantId?, groupId?, repoId?, ownerId?, payload, snapshot }` | Emitted on User/DeviceKey/Tenant/Category (Group)/Repo (`repo.moved`, `repo.merged`, `repo.archived` included)/RBAC mutations with an updated authorized snapshot. |
| `resync` | Same as `snapshot` | Emitted when a slow consumer overflows its backpressure queue (on drain), when the connected principal's permissions change, or when a stream moves or merges out of the principal's authorized scope/filter. |
| `runtime.status` | `{ ts, bridgeSeq, bridgeHash, simulatorAvailable, simulatorRunning, activeClients, totalFramesSent, totalDroppedFrames, writeQueueDepth, eventLoopLagMs }` | Emitted immediately when runtime feed controls (such as demo simulator start/stop) change state. |
| `integrity.verified` | `JournalIntegrityReport` | Emitted to the requesting principal and System Admins when cryptographic SHA-256 chain verification finishes. |
| `heartbeat` | `{ ts, bridgeSeq, bridgeHash, activeClients, totalFramesSent, totalDroppedFrames, writeQueueDepth, simulatorRunning, eventLoopLagMs }` | Keep-alive telemetry emitted every `BRIDGE_SSE_HEARTBEAT_MS` (default `15000`, `5000` in `--demo`). |

## REST Endpoints (`/api/v1`)

### Health, Probes, Metrics & Identity
- `GET /api/v1/health` — Full service health, `viewer: "bridge-main-viewer"`, `platform`, `version`, `listenPort`, journal head, SSE stats, event-loop lag, `capabilities: { repoMove, repoMerge, repoDelete, categoryManagement, sseHistoryWindow, subtasks }`, feature flags (`localAuthEnabled`, `localNeedsSetup`, `googleOAuthEnabled`, `googleOAuthMode`, `googleClientId`) (`503` while draining).
- `GET /api/v1/health/live` — Fast liveness probe (`200` alive, `503` draining).
- `GET /api/v1/health/ready` — Readiness probe for ALB / ECS / Cloud Foundry / Kubernetes / HAProxy (`200` ready, `503` starting or draining).
- `GET /api/v1/health/startup` — Startup probe (`200` ready, `503` booting).
- `GET /api/v1/metrics` — Prometheus / OpenMetrics text exposition (authenticated by default; public when `--metrics-public` / `BRIDGE_METRICS_PUBLIC=true`).
- `GET /viewer-config.js` — Runtime `window.__BRIDGE_MAIN_VIEWER_CONFIG__` script injected into `bridge-main-viewer` (respects `--base-path`).
- `GET /api/v1/me` — Active authenticated principal and visible scope counts.
- `GET /api/v1/principals` — List active sanitized principals/users (`hasPassword`, never `passwordHash`).
- `POST /api/v1/users` (alias `POST /api/v1/principals`) — Add user (`{ displayName, email?, principalId?, kind?, isAdmin?, password? }`; `isAdmin` requires System Admin).
- `PATCH /api/v1/users/:principalId` (alias `PATCH /api/v1/principals/:principalId`) — Update user (`{ displayName?, email?, kind?, isAdmin?, password? }`).
- `DELETE /api/v1/users/:principalId` (alias `DELETE /api/v1/principals/:principalId`) — Soft-delete user (`principal.deleted`), atomically revoking all active API tokens and Device Security Keys and blocking active sessions (System Admin only; protects `system:admin` and self-delete).
- `GET /api/v1/tokens` — List active sanitized API tokens visible to the caller (`tokenHash` strictly omitted).
- `POST /api/v1/tokens` — Issue an event-sourced SHA-256-hashed bearer API token (`n1b_...`, raw value returned once).
- `DELETE /api/v1/tokens/:tokenId` — Revoke an active API token (`principal.token.revoked`; owner or System Admin).
- `POST /api/v1/auth/cli/start` — Start a rate-limited, single-use CLI device-code login flow returning `{ requestId, pollSecret, userCode, verificationUrl, expiresAt, pollIntervalMs }` (`201`).
- `POST /api/v1/auth/cli/poll` — Poll CLI login authorization status with `{ requestId, pollSecret }`; returns `202` while pending, `200` with one-time revocable `token` on approval (immediately wiping memory on delivery), `403` on denial, or `410` on expiry/consumption.
- `POST /api/v1/auth/cli/exchange` — Headless non-browser CLI exchange accepting `{ deviceKey: "n1b_dkey_...", label? }` or `{ email, password, label? }` and minting a revocable event-sourced API token (`201`).
- `GET /api/v1/auth/cli/pending/:userCode` — Authenticated browser inspection of pending CLI login metadata (never exposes `pollSecret` or `requestId`).
- `POST /api/v1/auth/cli/approve` / `POST /api/v1/auth/cli/deny` — Authenticated, CSRF-protected browser approval (works with Google OAuth, 1-Click Device Security Key, or Local Email + Password sessions) or denial of a pending CLI login request.

### Multi-Dimensional Aggregations
- `GET /api/v1/aggregations?groupBy=tenant|group|owner&tenantId=&groupId=&ownerId=&repoId=&search=&includeArchived=false`
  Returns `AggregatedView` with `totals` and `buckets[]`. By default (`includeArchived=false`), persistent **`Archived`** categories and their hidden streams are excluded from active totals and buckets unless `includeArchived=true` or explicitly filtered via `groupId`.

### Tenants
- `GET /api/v1/tenants`
- `POST /api/v1/tenants` — `{ slug, name, description?, ownerId? }` — Atomically creates the Tenant and its persistent system **`Archived`** category (`slug: "archived"`, `systemCategory: "archived"`).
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
- `PATCH /api/v1/groups/:groupId` — `{ name?, description? }` (returns `409 SYSTEM_CATEGORY_PROTECTED` on renaming persistent `Archived`)
- `DELETE /api/v1/groups/:groupId` — Archives empty category/group (`group.archived`); returns `409 SYSTEM_CATEGORY_PROTECTED` on persistent `Archived`, and `409 GROUP_NOT_EMPTY` if active streams remain (move streams first via `POST /api/v1/repos/:repoId/move`)
- `PUT /api/v1/groups/:groupId/members/:principalId` — `{ role: "group_owner" | "collaborator" | "reader" }`
- `DELETE /api/v1/groups/:groupId/members/:principalId`

### Repositories & Number One Streams (within a Category / Group)
- `GET /api/v1/repos?tenantId=&groupId=&ownerId=&includeArchived=false` — Lists active authorized streams by default (pass `includeArchived=true` to include deleted/merged streams).
- `GET /api/v1/groups/:groupId/repos`
- `POST /api/v1/groups/:groupId/repos` — `{ slug, name, description?, ownerId?, remoteUrl?, workspaceId?, defaultBranch?, tags? }`; enforces `(groupId, slug)` uniqueness (`409 REPO_SLUG_EXISTS`) and active tenant-wide `workspaceId` uniqueness (`409 REPO_WORKSPACE_EXISTS`) to prevent duplicate streams.
- `GET /api/v1/repos/:repoId`
- `PATCH /api/v1/repos/:repoId`
- `POST /api/v1/repos/:repoId/move` — `{ targetGroupId }` — Event-sourced same-tenant category reassignment (`repo.moved`); requires manage permission on the repo and register permission in `targetGroupId` (any repo/group/tenant owner may move a stream into their Tenant's persistent `Archived` category to hide it).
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
