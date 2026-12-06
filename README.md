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
- **100% Non-Blocking & End-to-End Compressed (`32 MiB` Scaling)**: Zero synchronous filesystem I/O anywhere in `src/`. Uses async promise-serialized writes (`AsyncWriteQueue`), O(1)-memory async streaming replay, full-duplex HTTP/SSE compression (`br`, `gzip`, `deflate` on libuv threadpools + `Z_SYNC_FLUSH` per SSE frame, `16 MiB` wire / `32 MiB` decompressed ceilings), and backpressure-safe SSE fan-out (`SseHub`) that coalesces slow clients to snapshot `resync` frames without blocking healthy consumers.
- **Real-Time SSE Telemetry UI (`bridge-main-viewer`)**: Ships with a zero-build, air-gap-safe Karen-inspired optical HUD and smooth collapsible Tenant Dashboard (`bridge-main-viewer`) served automatically on **port `8080`** (default view), featuring a **Splunk-style SSE history picker**, **Glyph category maintenance**, **live subtask/subprocess & prompt trace inspection**, **Settings Maintenance CRUD**, **persistent protected `Archived` category**, native **Linux CLI Terminal HUD** (`bridge-main-viewer --cli`) or **Windows desktop/web/CLI launcher**, and swappable via `--api-only` / `--viewer-dir`.
- **Event-Sourced Stream Merge, Delete & Duplicate Prevention**: Prevents duplicate Tenants, ghost streams, and duplicate entity registrations tenant-wide, with event-sourced stream merge (`POST /api/v1/repos/:repoId/merge`), soft-delete (`DELETE /api/v1/repos/:repoId`), and `n1 bridge deduplicate` integration.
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

### Production & Local Service Mode (Port 8080, Zero-Cloud Local Auth, Device Security Keys, Settings Maintenance & Persistent `Archived`)

Runs **100% locally on your own machine — zero Google Cloud account or API keys required!**

**Step 1 (Required on install)**: Configure your Administrator email (defaults to `onimurasame@gmail.com`) via `n1-bridge setup`, `BRIDGE_ADMIN_EMAIL`, or the Linux/Windows service installers.  
**Step 2 (Local Password + 1-Click Device Security Key)**:

```bash
# Interactive first-time setup wizard (Step 1: Admin email, Step 2: scrypt-hashed local admin password)
n1-bridge setup --admin-email onimurasame@gmail.com

# Or run directly — on first browser visit, Bridge prompts once to create your local Admin password!
BRIDGE_ADMIN_EMAIL="onimurasame@gmail.com" \
node dist/cli.js serve --service --host 0.0.0.0 --port 8080 --data-dir /var/lib/numberone-bridge
```

- **Local Email & Password Login (Default, Zero Cloud)**: Passwords are hashed asynchronously with Node.js native `scrypt` (random salt + `timingSafeEqual`), never exposed over REST/SSE, and backed by an `HttpOnly; SameSite=Lax` signed session cookie (`n1b_local_session`, persisted across restarts via `<dataDir>/.local-session.key` mode `0600`) with brute-force rate limiting and CSRF protection.
- **Device Security Keys (1-Click Login on Your Device)**:
  - **In-Browser Hardware-Grade Key (ECDSA P-256)**: Check *"Save a Device Security Key on this device"* when signing in (or enroll in **Settings (`⚙`) → Device Keys**). Your browser generates a **non-extractable WebCrypto ECDSA P-256 keypair** stored locally in IndexedDB; Bridge stores only the public key and authenticates 1-click sign-in via single-use cryptographic challenge-response.
  - **Portable Key File (`.n1b-device-key.json`)**: Generate & download a portable 256-bit security key file (stored strictly as a SHA-256 hash on Bridge) to keep on a device or USB drive and sign in with **"Sign in with Portable Key File"**. Revoke any device key instantly in **Settings (`⚙`) → Device Keys**.
- **Admin Login & Settings → Maintenance (`⚙`)**: Sign in as your Step 1 Admin (`onimurasame@gmail.com`) and open **Settings (`⚙`) → Maintenance** to **Add, Update, and Delete Users (with local passwords), Tenants, Categories, and Device Security Keys** live over SSE. Deleting a user immediately revokes all their API tokens, Device Security Keys, and active sessions.
- **Persistent `Archived` Category**: Every Tenant automatically includes a protected, persistent **`Archived`** category (cannot be deleted or renamed). Move unused or retired streams into `Archived` (via the one-click Archive icon or Move control) to hide them from active dashboard totals and the optical stream canvas, and toggle **Archived (`N`)** whenever you want to inspect or restore them.
- **Optional Google OAuth**: If you also want Google Sign-In on a hosted deployment, set `BRIDGE_GOOGLE_CLIENT_ID` (simplest Client-ID-only GIS mode, or add `BRIDGE_GOOGLE_CLIENT_SECRET` for redirect+PKCE). Leave it unset for 100% local authentication.

Generate native service descriptors directly from the CLI:

```bash
n1-bridge service print-systemd   # Hardened Linux systemd unit
n1-bridge service print-winsw     # Windows Service WinSW XML
n1-bridge service print-cf        # Cloud Foundry manifest.yml
n1-bridge service status --url http://127.0.0.1:8080
```

### Sign In Once from the CLI (Survives Every `n1` & `n1-bridge` Update — Zero Manual Tokens!)

Instead of copying and pasting Bearer tokens across updates or shells, sign in **once per machine** using your browser session (**Google OAuth**, **1-Click Device Security Key**, or **Local Email + Password**) or a downloaded Portable Device Key file (`.n1b-device-key.json`):

```bash
# Interactive browser approval (opens ?cliAuth=XXXX-XXXX; works with Google, Device Key, or Local Auth):
n1-bridge login --bridge-url http://127.0.0.1:8080
# Or from @shadow-software-platform/numberone:
n1 bridge login --bridge-url http://127.0.0.1:8080 --allow-private-hosts

# Headless / SSH sign-in with a Portable Device Security Key file (no browser required):
n1-bridge login --bridge-url http://127.0.0.1:8080 --key-file ~/my-device.n1b-device-key.json

# Verify active login or sign out (revokes CLI token on Bridge):
n1-bridge whoami
n1-bridge logout
```

Credentials are saved atomically to **`~/.numberone/credentials.json`** (mode `0600`, outside the npm package directory) and are automatically picked up by `n1 bridge push`, `n1 bridge verify-flow`, `n1-bridge connect`, `n1-bridge connect-antigravity`, `bridge-main-viewer`, and the Linux/Windows Antigravity watcher installers without needing `--token`.

### Connect a Live Local `@shadow-software-platform/numberone` Workspace

Stream events non-blockingly from any folder initialized with `n1 attach .` (automatically uses `~/.numberone/credentials.json` when `--token` is omitted):

```bash
n1-bridge connect \
  --workspace /path/to/my-project \
  --repo-id rep_01...
```

### Stream Local Antigravity Chats (`transcript.jsonl`) Automatically

Tail `~/.gemini/antigravity/brain` and `~/.gemini/jetski/brain` non-blockingly with secret redaction and persistent byte-offset checkpoints (automatically uses `~/.numberone/credentials.json` when `--token` / `BRIDGE_TOKEN` is omitted):

```bash
n1-bridge connect-antigravity --repo-id rep_01...

# Or install as a background Linux systemd --user service (auto-reads ~/.numberone/credentials.json):
BRIDGE_REPO_ID=rep_01... ./deploy/linux/install-antigravity-watcher.sh
```

### Verify Cryptographic Integrity or Rebuild Projections

```bash
node dist/cli.js verify --data-dir ./.bridge-data
node dist/cli.js replay --data-dir ./.bridge-data
```

---

## Documentation

- **[Main Interactive Documentation Portal (GitHub Pages)](https://shadow-software-platform.github.io/numberone/#bridge-platform)** — Unified interactive web portal covering **Number One (`n1`)** and **Number One Bridge (`n1-bridge`)** capabilities, CLI/MCP reference, and 24 Archify visual diagrams.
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
