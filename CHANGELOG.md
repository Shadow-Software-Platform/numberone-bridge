# Changelog

All notable changes to **Number One Bridge (`@shadow-software-platform/numberone-bridge`)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-22

### Added
- **Automated Zero-Secret OIDC npm Release Pipeline (`.github/workflows/release.yml`, `scripts/release.mjs`, `package.json`)**:
  - Wired GitHub `release: [published]` events alongside `v*.*.*` tag pushes and `workflow_dispatch`, excluded `!dist/**/*.map` from packed npm tarballs, and widened uncached npm registry propagation polling to `600 s` (`HTTP 202 Accepted` async publish resilience) with SLSA v1 provenance and GitHub Artifact Attestations.
  - Added deterministic `npm run release:prepare` (`scripts/release.mjs`) and fallback version lockstep checks in `scripts/preflight.mjs` across `package.json`, `package-lock.json`, `CHANGELOG.md`, and runtime/viewer version defaults.
- **End-to-End HTTP/SSE Stream Compression & 32 MiB Large-Payload Scaling (`src/core/compression.ts`, `src/server/http-server.ts`, `src/sse/sse-hub.ts`)**:
  - Added linear-time `Accept-Encoding` negotiation (`br`, `gzip`, `deflate`) with asynchronous libuv-threadpool response compression (`thresholdBytes = 512`) and `Vary: Accept-Encoding` headers.
  - Added compressed request body ingestion (`Content-Encoding: gzip|deflate|br`) with strict `16 MiB` wire ceiling and `32 MiB` decompressed ceiling (protecting against zip bombs while enabling large multi-project batches).
  - Added live streaming SSE compression (`gzip` / `deflate` with `Z_BEST_SPEED` + `Z_SYNC_FLUSH` per frame) across `SseHub` and `bridge-main-viewer` SSE clients.
- **Tenant, Ghost Stream & Entity Deduplication (`src/engine/bridge-engine.ts`, `src/projections/bridge-projection.ts`)**:
  - Eliminated duplicate tenants, ghost streams, and entity duplicates with strict tenant-wide active stream lookups and idempotent registration checks.
- **Antigravity Chat Watcher & Prompt Input/Inference/Output Traces (`src/connector/antigravity-connector.ts`, `ui/`)**:
  - Added `n1-bridge connect-antigravity` and Linux/Windows background service installers to tail local Antigravity `transcript.jsonl` chats with secret redaction and persistent byte-offset checkpoints.
  - Added secret-redacted `promptTrace` (`input`, `inference`, `output`, `model`, `latencyMs`) projection, SSE fan-out, and `bridge-main-viewer` Stream Inspector rendering.
- **Glyph Category Maintenance, Splunk-Style SSE History Picker & Subtask/Subprocess Visualization (`ui/`, `src/sse/sse-hub.ts`)**:
  - Added Splunk-style historical time-window replay over SSE (`historyMode=window`, `since`, `until`, `history.batch`, `history.complete`), live Glyph category management, and real-time subtask/subprocess lineage visualization in `bridge-main-viewer`.
- **Security & CI Hardening (`scripts/preflight.mjs`, `.github/workflows/`)**:
  - Resolved CodeQL alert #13, Scorecard workflow alerts, and Dependabot triage `startup_failure`, and added unified local `npm run preflight` (`--codeql`) parity checks.
- **One-Time Browser & Headless CLI Login (`src/server/cli-auth.ts`, `src/runtime/cli-credentials.ts`, `ui/`)**:
  - Added rate-limited, single-use CLI device-code authorization endpoints (`POST /api/v1/auth/cli/start`, `/poll`, `GET /api/v1/auth/cli/pending/:userCode`, `POST /api/v1/auth/cli/approve`, `/deny`) plus browser approval modal (`/?cliAuth=XXXX-XXXX`) working seamlessly with **Google OAuth**, **1-Click Device Security Keys**, and **Local Email + Password** sessions.
  - Added headless CLI credential exchange (`POST /api/v1/auth/cli/exchange`) accepting Portable Device Security Keys (`.n1b-device-key.json`) or Local Email + Password, plus event-sourced token listing/revocation (`GET /api/v1/tokens`, `DELETE /api/v1/tokens/:tokenId`).
  - Added async-only shared `~/.numberone/credentials.json` (`0o600`) storage and `n1-bridge login`, `n1-bridge whoami`, and `n1-bridge logout` commands; `n1-bridge connect`, `connect-antigravity`, `bridge-main-viewer`, and the Linux/Windows Antigravity watcher installers automatically load saved credentials without manual `--token` flags.

## [0.2.0] - 2026-12-03

### Added
- **Zero-Cloud Local Email + Password Authentication**: Native Node.js `scrypt` password hashing (zero new dependencies), signed `HttpOnly` session cookie (`n1b_local_session`), persistent auto-generated signing key (`.local-session.key`), per-IP login rate limiting, Origin/CSRF protection, and a one-time first-visit browser Admin password setup flow (`POST /api/v1/auth/local/setup`, `POST /api/v1/auth/local/login`, `POST /api/v1/auth/local/logout`).
- **1-Click Device Security Keys**:
  - Browser-bound **WebCrypto non-extractable ECDSA P-256** private keys stored in IndexedDB with single-use challenge-response login (`POST /api/v1/auth/device-key/challenge` + `POST /api/v1/auth/device-key/verify`), anti-replay defense, and one-click sign-in on trusted devices.
  - Downloadable **Portable Device Key Files** (`.n1b-device-key.json`) with SHA-256 hashed secrets on the server for portable 1-click sign-in across machines/browsers.
  - Self-service **Settings (`⚙`) → Device Keys** tab to enroll, download, inspect last-used timestamps, and instantly revoke device keys (`GET/POST/DELETE /api/v1/auth/device-keys`).
- **Required Step 1 Admin Email & Safe Upgrade Installers**: Required Admin Email step in `n1-bridge setup`, `deploy/linux/install-linux-service.sh` (with safe in-place `bridge.env` upgrade preserving `BRIDGE_ADMIN_TOKEN`), and `deploy/windows/install-windows-service.ps1`, plus optional local password hashing (`BRIDGE_ADMIN_PASSWORD_HASH`).
- **Settings (`⚙`) → Maintenance UI & Admin CRUD**: In-app administration for **Users** (create, update role/password/status, delete), **Tenants** (create, rename/update, archive), **Categories** (create, edit, archive with reassignment), and **Device Keys**.
- **Persistent Protected `Archived` Category**: Every Tenant automatically maintains a protected `Archived` category (`isArchivedCategory: true`) that cannot be deleted/archived, with one-click stream archiving/restoring and collapsible UI visibility.
- **Optional Google OAuth 2.0 / OIDC**: Supports zero-secret Client-ID-only Google Identity Services (GIS) one-click sign-in as well as full OAuth 2.0 Authorization Code + PKCE (`S256`) + JWKS RS256 verification when `BRIDGE_GOOGLE_CLIENT_ID` is configured.
- **Event-Sourced Stream Merge, Stream Delete & Duplicate Workspace Prevention**: Merge duplicate streams across categories (`POST /api/v1/repos/:repoId/merge`), soft-delete streams (`DELETE /api/v1/repos/:repoId`), and prevent duplicate workspace stream registrations.
- **Supply-Chain Hardening & Portable Number One (`n1`) Tooling**:
  - Portable Number One (`n1`) Git hooks under `.githooks/` (`post-commit`, `post-checkout`, `post-merge`, `pre-push` with local workflow-integrity gate), `scripts/install-n1-hooks.sh`, and portable AI harness instructions (`AGENTS.md`, `CLAUDE.md`, `.cursor/rules/numberone.mdc`, `.github/copilot-instructions.md`).
  - Hardened GitHub Actions security and release suite (`ci.yml`, `codeql.yml`, `dependency-review.yml`, `dependabot.yml`, `dependabot-triage.yml`, `workflow-security.yml`, `scorecard.yml`, `release.yml`), governance files, and migration to `@shadow-software-platform/numberone-bridge`.

## [0.1.0] - 2026-11-27

### Added
- Initial event-sourced, non-blocking Number One Bridge with segmented SHA-256 hash-chained NDJSON journal, hierarchical Tenant/Group/Repo RBAC, event-sourced bearer tokens, backpressure-safe real-time SSE hub, workspace connector (`n1-bridge connect`), and bundled zero-build telemetry UI.
