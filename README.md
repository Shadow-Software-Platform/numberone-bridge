# Number One Bridge (`n1-bridge`)

**Event-sourced, non-blocking aggregation bridge and real-time Server-Sent Events (SSE) control plane for [`@shadow-software-platform/numberone`](https://github.com/Shadow-Software-Platform/numberone) streams.**

[![CI](https://github.com/Shadow-Software-Platform/numberone-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Shadow-Software-Platform/numberone-bridge/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Shadow-Software-Platform/numberone-bridge/actions/workflows/codeql.yml/badge.svg)](https://github.com/Shadow-Software-Platform/numberone-bridge/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Shadow-Software-Platform/numberone-bridge/badge)](https://scorecard.dev/viewer/?uri=github.com/Shadow-Software-Platform/numberone-bridge)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-059669.svg)](./LICENSE)

---

## Overview

Number One Bridge aggregates Number One (`.numberone/`) workspace streams across repositories and teams into one real-time, cryptographically verifiable control plane:

- **Multi-Dimensional Stream Aggregation**: Pivot and aggregate every stream dynamically by **Tenant**, **Group**, or **Owner**.
- **Hierarchical RBAC Authority Model**:
  - **Tenant** — Overarching container (`owner > member`) that holds multiple Groups.
  - **Group** — Roles in strict order of authority: **`Group Owner` (`group_owner`) > `Collaborator` (`collaborator`) > `Reader` (`reader`)**.
  - **Repository / Stream** — Roles in strict order of authority: **`Owner` (`owner`) > `Reader` (`reader`)**.
- **100% Event-Sourced**: Every tenant, group, repo, RBAC grant/revoke, API token issuance, and ingested Number One stream event is persisted as an immutable, SHA-256 hash-chained `BridgeEvent` in a segmented NDJSON journal. Projections are deterministically rebuildable from seq 1.
- **100% Non-Blocking**: Zero synchronous filesystem I/O anywhere in `src/`. Uses async promise-serialized writes (`AsyncWriteQueue`), O(1)-memory async streaming replay, and backpressure-safe SSE fan-out (`SseHub`) that coalesces slow clients to snapshot `resync` frames without blocking healthy consumers.
- **Real-Time SSE Telemetry UI (VectorUX-Ready)**: Ships with a clean zero-build vanilla HTML/CSS/JS live control plane showing per-stream growth sparklines, byte throughput, velocity (`events/min`), category breakdown, active AI harnesses, Officer KPIs, and hash-chain status — decoupled behind `/api/v1/*` and `/api/v1/sse` so **VectorUX** can drop in cleanly via `--api-only`.

---

## Quick Start

Requires **Node.js >= 22**.

```bash
npm install
npm run build

# Launch in interactive Demo Mode (seeds multi-tenant RBAC topology + live simulated streams)
node dist/cli.js serve --demo
```

Open `http://127.0.0.1:4100` to observe streams growing in real time over SSE, pivot between **By Tenant**, **By Group**, and **By Owner**, switch principals (`Tenant Owner`, `Group Owner`, `Collaborator`, `Group Reader`, `Repo Owner`, `Repo Reader`) to see RBAC isolation live, and verify the SHA-256 event journal.

### Production Server Mode (Token Auth & VectorUX API-Only)

```bash
BRIDGE_ADMIN_TOKEN="replace-with-strong-secret" \
BRIDGE_CORS_ORIGIN="https://vectorux.example.com" \
node dist/cli.js serve --api-only --host 0.0.0.0 --port 4100 --data-dir /var/lib/numberone-bridge
```

### Connect a Live Local `@shadow-software-platform/numberone` Workspace

Stream events non-blockingly from any folder initialized with `n1 attach .`:

```bash
node dist/cli.js connect \
  --workspace /path/to/my-project \
  --bridge-url http://127.0.0.1:4100 \
  --repo-id rep_01... \
  --token n1b_...
```

### Verify Cryptographic Integrity or Rebuild Projections

```bash
node dist/cli.js verify --data-dir ./.bridge-data
node dist/cli.js replay --data-dir ./.bridge-data
```

---

## Documentation

- **[Architecture & RBAC Guide (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md)** — Event-sourcing journal layout, non-blocking pipeline, authority precedence matrix, and SSE backpressure handling.
- **[REST & SSE API Contract (`docs/API_AND_SSE_CONTRACT.md`)](./docs/API_AND_SSE_CONTRACT.md)** — Complete endpoint and SSE event schema specification for VectorUX and external clients.
- **[Security Policy & Threat Model (`SECURITY.md`)](./SECURITY.md)** — Threat model, cryptographic integrity, secret redaction, and private vulnerability reporting.
- **[Platform Security Hardening Blueprint (`docs/PLATFORM_SECURITY_HARDENING.md`)](./docs/PLATFORM_SECURITY_HARDENING.md)** — Organization-wide GitHub, CI/CD, supply-chain, container/IaC, and Number One governance controls across `Shadow-Software-Platform`.

---

## Development & Testing

```bash
npm ci
npm run hooks:install       # Wire portable .githooks/ (Number One hooks + pre-push integrity gate)
npm run typecheck
npm run build
npm test
npm run verify:workflows    # Verify 40-char Action SHA pins, permissions, CodeQL lockstep & Dockerfile digests
```

## License

Licensed under the **[GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`)](./LICENSE)** (see [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE)), matching [`@shadow-software-platform/numberone`](https://github.com/Shadow-Software-Platform/numberone).
