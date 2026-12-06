# Number One Bridge — Architecture Guide

Number One Bridge is a **100% event-sourced, non-blocking aggregation control plane** for [`@shadow-software-platform/numberone`](https://github.com/Shadow-Software-Platform/numberone) streams.

## 1. End-to-End Event Sourcing (Zero Mutable State)

Every entity mutation, permission change, token lifecycle action, and ingested Number One stream event is appended as an immutable, SHA-256 hash-chained `BridgeEvent` into a segmented append-only NDJSON journal:

```text
.bridge-data/
├── journal/
│   ├── head.json          # Atomic tip pointer (lastSeq, lastEventId, lastHash, activeSegment)
│   ├── 000001.ndjson      # Immutable hash-chained BridgeEvents (newline-delimited JSON)
│   └── 000002.ndjson      # Automatic segment rotation
└── snapshots/
    └── latest.json        # Digest-verified optional CQRS read-model checkpoint
```

- **Cryptographic integrity**: Every `BridgeEvent` computes `hash = SHA256(canonicalJson(immutableFields + prevHash))`. Tampering with any line invalidates the chain and causes `verifyIntegrity()` and cold boot `open()` to fail closed.
- **Secret redaction**: Before any payload hits disk or fans out over SSE, OWASP secret patterns (GitHub/GitLab/npm/AWS/Anthropic/OpenAI/Stripe keys, PEM keys, JWTs, `n1b_*` Bridge tokens, credentialed URIs) are redacted deterministically.
- **Deterministic replay**: Deleting `snapshots/` and running `n1-bridge replay` (or restarting the server) streams the journal in O(1) memory via `AsyncGenerator` and reconstructs the exact CQRS read model.

## 2. 100% Non-Blocking Execution Pipeline

- **Zero synchronous filesystem I/O**: Enforced by an automated fitness test across `src/`. Every read, write, append, atomic rename, directory listing, and journal stream uses `node:fs/promises` and async streams (`fs.createReadStream` + `readline`).
- **FIFO Async Serialization (`AsyncWriteQueue`)**: Concurrent REST mutations and stream ingestions are linearized asynchronously via promise chaining without blocking the Node.js event loop or holding synchronous OS locks.
- **Asynchronous HTTP/SSE Compression & 32 MiB Scaling (`src/core/compression.ts`)**: Negotiates `br`/`gzip`/`deflate` on libuv worker threads for REST responses, streams `gzip`/`deflate` with `Z_SYNC_FLUSH` per frame on live SSE connections, and accepts compressed ingestion requests up to `16 MiB` wire / `32 MiB` decompressed ceilings without stalling the event loop.
- **Zero-Cloud Local Auth, Device Security Keys & Update-Proof CLI Auth (`src/server/local-auth.ts`, `src/server/cli-auth.ts`, `src/runtime/cli-credentials.ts`)**: Uses async Node.js `scrypt` password hashing, WebCrypto non-extractable ECDSA P-256 browser keys / Portable Key Files (`.n1b-device-key.json`), and single-use CLI device-code approval persisting revocable credentials to `~/.numberone/credentials.json` (`0o600`).
- **Asynchronous SSE Fan-Out (`SseHub`)**:
  - Ingestion ACKs (`202 Accepted`) return without blocking on SSE formatting.
  - Fan-out executes via `setImmediate` with per-client bounded write queues (`BRIDGE_SSE_MAX_CLIENT_QUEUE`, default 256).
  - If a slow/stalled SSE consumer triggers socket backpressure (`res.write() === false`) and overflows its bounded queue, stale deltas are dropped and coalesced into a single fresh `event: resync` snapshot when the socket drains — protecting both server memory and healthy subscribers.
  - Supports zero-loss `Last-Event-ID` cursor catch-up from the in-memory ring buffer or async disk stream.

## 3. Multi-Tenant Container & Hierarchical RBAC

```text
Tenant (Overarching Container: owner > member)
 ├── Group A (Roles in authority order: group_owner > collaborator > reader)
 │    ├── Repo Stream 1 (Roles in authority order: owner > reader)
 │    └── Repo Stream 2 (owner > reader)
 └── Group B (group_owner > collaborator > reader)
      └── Repo Stream 3 (owner > reader)
```

### Authority Matrix

| Role | Scope | Read Streams & SSE | Ingest Streams | Register Repos | Manage Repo Roles / Transfer | Manage Group & Group Roles | Create Groups / Manage Tenant |
|---|---|---|---|---|---|---|---|
| **Tenant Owner** (`owner`) | Tenant | All in Tenant | All in Tenant | All in Tenant | All in Tenant | All in Tenant | Yes |
| **Group Owner** (`group_owner`) | Group | All in Group | All in Group | Yes (any owner) | All in Group | Yes | No |
| **Collaborator** (`collaborator`) | Group | All in Group | All in Group | Yes (self-owned) | Only repos they own | No | No |
| **Group Reader** (`reader`) | Group | All in Group | No | No | No | No | No |
| **Repo Owner** (`owner`) | Repo | This Repo | This Repo | No | This Repo | No | No |
| **Repo Reader** (`reader`) | Repo | This Repo | No | No | No | No | No |

### Strict Isolation Guarantees
- Every REST query (`/api/v1/aggregations`, `/api/v1/events`, `/api/v1/repos`) AND every SSE event frame is evaluated against the authenticated principal's effective RBAC permissions.
- When a principal's role is granted or revoked while connected to SSE, the server immediately emits an `event: resync` snapshot updating their authorized view.

## 4. Multi-Dimensional Stream Aggregation & Growth Metrics

Streams are dynamically aggregated across three perspectives:
1. **By Tenant** (`groupBy=tenant`) — hierarchical `Tenant -> Groups -> Streams` with nested rollups and role rosters.
2. **By Group** (`groupBy=group`) — flat Group buckets with parent Tenant context and `group_owner > collaborator > reader` rosters.
3. **By Owner** (`groupBy=owner`) — aggregates all repositories owned by each principal across all authorized Tenants and Groups.

Each stream maintains live, incrementally updated usage & growth telemetry:
- Total events, total payload + fallback blob bytes, tip source seq, and upstream Number One SHA-256 hash chain verification (`verified` | `gap_detected` | `hash_mismatch`).
- Sliding-window velocity (`eventsPerMinute`, `bytesPerMinute`, 1m/5m counters) and 24-bucket rolling growth sparkline series.
- Category breakdown (`workspace`, `filesystem`, `git`, `execution`, `chat`, `issues`, `memory`, `authority`, `crew`, `kpi`, `sync`), active AI/tool harnesses, actor kinds, active sessions, and extracted Number One intelligence (lessons, decisions, directives, open issues, crashes, Officer KPI scores).
