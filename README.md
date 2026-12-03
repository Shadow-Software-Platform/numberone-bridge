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
- **Real-Time SSE Telemetry UI (`bridge-main-viewer`)**: Ships with a zero-build, air-gap-safe Karen-inspired optical HUD and smooth collapsible Tenant Dashboard (`bridge-main-viewer`) served automatically on **port `8080`** (default view), runnable natively as a **Linux CLI Terminal HUD** (`bridge-main-viewer --cli`) or **Windows desktop/web/CLI launcher**, and swappable via `--api-only` / `--viewer-dir`.
- **Full-Spectrum Deployment & Multi-Cloud IaC**: Ready-to-install service packages and IaC modules for **Windows Service** (WinSW/NSSM/IIS), **Linux** (systemd/OpenRC/SysVinit/NGINX/Caddy/HAProxy/Apache/nFPM), **AWS ECS** (Fargate/EC2/CodeDeploy), **Cloud Foundry** (`VCAP` & rolling push), **Docker/Podman**, **Kubernetes/Helm**, **Nomad**, plus **Terraform, OpenTofu, Pulumi, AWS CloudFormation, AWS CDK, Azure Bicep, Ansible, Crossplane, and Packer** across AWS, Azure, GCP, DigitalOcean, and OCI.

---

## Quick Start

Requires **Node.js >= 22**.

```bash
npm install
npm run build

# Launch in interactive Demo Mode (serves bridge-main-viewer on port 8080)
node dist/cli.js serve --demo
```

Open `http://127.0.0.1:8080/` for the default **`bridge-main-viewer`** control plane, or launch it from your terminal:

```bash
# Linux / Windows Terminal real-time ANSI CLI HUD (100% SSE, upwards green size / downwards red latency bars)
bridge-main-viewer --cli --url http://127.0.0.1:8080

# Local web/app-window viewer proxy targeting a remote corporate Bridge service
bridge-main-viewer --web --app-window --url https://bridge.corp.example.com:8080 --token n1b_...
```

### Production Service Mode (Port 8080, Simplest Google OAuth, Settings Maintenance & Persistent `Archived`)

**Step 1 (Required on install)**: Configure your Administrator Google email (via `n1-bridge setup`, `BRIDGE_ADMIN_EMAIL`, or the Linux/Windows service installers).  
**Step 2 (Simplest Google OAuth — Client ID only, no Client Secret needed)**:

```bash
# Optional interactive first-time setup wizard (Step 1 required: Admin email, Step 2: Google Client ID)
n1-bridge setup --admin-email onimurasame@gmail.com --google-client-id "your-client-id.apps.googleusercontent.com"

# Or run directly with environment variables (Client Secret is optional!)
BRIDGE_ADMIN_EMAIL="onimurasame@gmail.com" \
BRIDGE_GOOGLE_CLIENT_ID="your-client-id.apps.googleusercontent.com" \
BRIDGE_ADMIN_TOKEN="replace-with-strong-secret" \
BRIDGE_TRUST_PROXY="true" \
node dist/cli.js serve --service --host 0.0.0.0 --port 8080 --data-dir /var/lib/numberone-bridge
```

- **Simplest Google OAuth (`gis` mode)**: Set only `BRIDGE_GOOGLE_CLIENT_ID` and add your origin (e.g. `http://localhost:8080` or `https://<your-domain>`) to **Authorized JavaScript origins** in Google Cloud Console. Bridge cryptographically verifies Google's `RS256` OIDC ID token via Google JWKS + single-use nonce and issues an `HttpOnly; SameSite=Lax` signed session cookie (auto-persisting a 256-bit key in `<dataDir>/.oauth-session.key`). *(If you also set `BRIDGE_GOOGLE_CLIENT_SECRET`, Bridge additionally enables the server-side Authorization Code + PKCE `S256` redirect flow at `/api/v1/auth/google/login`.)*
- **Admin Login & Settings → Maintenance (`⚙`)**: Sign in with Google as your Step 1 Admin email (defaults to `onimurasame@gmail.com`) and open **Settings (`⚙`) → Maintenance** to **Add, Update, and Delete Users, Tenants, and Categories** live over SSE. Users added in Maintenance are immediately authorized for Google OAuth sign-in; deleted users are immediately blocked and have API tokens revoked.
- **Persistent `Archived` Category**: Every Tenant automatically includes a protected, persistent **`Archived`** category (cannot be deleted or renamed). Move unused or retired streams into `Archived` (via the one-click Archive icon or Move control) to hide them from active dashboard totals and the optical stream canvas, and toggle **Archived (`N`)** whenever you want to inspect or restore them.

Generate native service descriptors directly from the CLI:

```bash
n1-bridge service print-systemd   # Hardened Linux systemd unit
n1-bridge service print-winsw     # Windows Service WinSW XML
n1-bridge service print-cf        # Cloud Foundry manifest.yml
n1-bridge service status --url http://127.0.0.1:8080
```

### Connect a Live Local `@shadow-software-platform/numberone` Workspace

Stream events non-blockingly from any folder initialized with `n1 attach .`:

```bash
node dist/cli.js connect \
  --workspace /path/to/my-project \
  --bridge-url http://127.0.0.1:8080 \
  --repo-id rep_01... \
  --token n1b_...
```

### Stream Local Antigravity Chats (`transcript.jsonl`) Automatically

Tail `~/.gemini/antigravity/brain` and `~/.gemini/jetski/brain` non-blockingly with secret redaction and persistent byte-offset checkpoints:

```bash
n1-bridge connect-antigravity \
  --bridge-url http://127.0.0.1:8080 \
  --repo-id rep_01... \
  --token n1b_...

# Or install as a background Linux systemd --user service:
./deploy/linux/install-antigravity-watcher.sh
```

### Verify Cryptographic Integrity or Rebuild Projections

```bash
node dist/cli.js verify --data-dir ./.bridge-data
node dist/cli.js replay --data-dir ./.bridge-data
```

---

## Documentation

- **[Enterprise Deployment & IaC Guide (`docs/DEPLOYMENT.md`)](./docs/DEPLOYMENT.md)** — Windows Service, Linux systemd/OpenRC/SysVinit, AWS ECS, Cloud Foundry, Kubernetes/Helm, Terraform/OpenTofu, Pulumi, CloudFormation, CDK, Bicep, Ansible, Crossplane, Packer, and `bridge-main-viewer` runbooks.
- **[Architecture & RBAC Guide (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md)** — Event-sourcing journal layout, non-blocking pipeline, authority precedence matrix, and SSE backpressure handling.
- **[REST & SSE API Contract (`docs/API_AND_SSE_CONTRACT.md`)](./docs/API_AND_SSE_CONTRACT.md)** — Complete endpoint, health/readiness/metrics probe, and SSE event schema specification.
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
