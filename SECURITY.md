# Security Policy & Threat Model — Number One Bridge (`n1-bridge`)

## Threat Model & Implemented Controls (OWASP ASVS / CWE / NIST SSDF)

- **Tamper-Evident Event Journal & Deterministic Replay**:
  - Every tenant, group, repository, RBAC grant/revoke, API token issuance/revocation, and ingested `@shadow-software-platform/numberone` stream event is persisted as an immutable, SHA-256 hash-chained `BridgeEvent` (`prevHash` -> `hash` via canonical JSON serialization in `src/core/hash.ts`) across segmented NDJSON journal files (`src/store/async-event-store.ts`).
  - Cold boot `open()` and `n1-bridge verify` validate chain continuity fail-closed; tampering with any historical line invalidates the chain.
  - CQRS read-model projections (`src/projections/bridge-projection.ts`) verify snapshot digests and rebuild deterministically from seq 1 via O(1)-memory async streaming replay.
- **Hierarchical Multi-Tenant RBAC, Local Auth, Device Security Keys, Optional Google OAuth & Token Authentication (CWE-285 / CWE-306 / CWE-208 / CWE-352 / CWE-601 / CWE-916)**:
  - All `/api/v1/*` endpoints except `/api/v1/health*` and `/api/v1/auth/*` require authentication (`src/server/auth.ts`).
  - **Built-in Local Email + Password & Device Security Key Auth (`src/server/local-auth.ts`, `src/core/password.ts`, zero cloud required)**:
    - Passwords are hashed asynchronously with Node.js native `crypto.scrypt` (`N=16384, r=8, p=1`, 128-bit random salt, 512-bit derived key) and verified in constant time with `timingSafeEqual`; `passwordHash` is stripped by `sanitizePrincipal` and never sent over REST or SSE.
    - First-time browser setup (`POST /api/v1/auth/local/setup`) is strictly restricted to the configured admin email(s) and atomically locks out (`409 ALREADY_INITIALIZED`) once any principal has a password hash.
    - **Device Security Keys** support non-extractable browser WebCrypto **ECDSA P-256** keys (private key stored inside IndexedDB; verified via single-use 256-bit challenge-response bound to an `HttpOnly` signed challenge cookie) and portable 256-bit `n1b_dkey_...` secret keys (persisted strictly as SHA-256 hashes in the event journal and redacted by `src/core/redactor.ts`). Revoking a key or deleting its owner immediately invalidates both future logins and active device-key sessions.
    - Local sessions use HKDF-SHA256-derived **AES-256-GCM AEAD** encrypted `HttpOnly; SameSite=Lax` cookies (`n1b_local_session`) backed by a random 256-bit key persisted asynchronously at `<dataDir>/.local-session.key` (`0600`), with sliding-window login rate limiting (`429`), server-side `sid` revocation on logout, and Origin/Referer/`Sec-Fetch-Site`/MIME CSRF enforcement on all state-changing mutations.
  - Optional zero-dependency Google OAuth 2.0 + OIDC (`src/server/google-oauth.ts`) supports both **Client-ID-only Google Identity Services (`gis`)** (`GET /api/v1/auth/google/nonce` + `POST /api/v1/auth/google/id-token`, persisting a random 256-bit key at `<dataDir>/.oauth-session.key` mode `0600` when no secret is supplied) and optional **Authorization Code + PKCE (`S256`)** redirect flow (when `BRIDGE_GOOGLE_CLIENT_SECRET` is also set). Both modes enforce strict `RS256` signature verification against Google JWKS, `email_verified === true`, single-use OIDC `nonce`, fail-closed email/domain/event-sourced-user authorization (default admin `onimurasame@gmail.com`, immediately rejecting deleted users and revoking their tokens), open-redirect `returnTo` validation, HKDF-SHA256-derived **AES-256-GCM AEAD** encrypted HttpOnly `SameSite=Lax` session/transaction cookies, server-side `sid` revocation on logout, and Origin/Referer/`Sec-Fetch-Site`/MIME CSRF verification on all cookie-authenticated mutations.
  - `BRIDGE_ADMIN_TOKEN` is compared in constant time via equal-length padded UTF-8 buffers (`timingSafeUtf8Equals`).
  - Issued API bearer tokens (`n1b_*`) are persisted strictly as SHA-256 hashes in the event journal (`ApiTokenRecord`); raw token values are returned once at issuance and never stored on disk.
  - Development header auth (`X-Bridge-Principal` / `?principal=`) is **disabled by default** (`BRIDGE_ALLOW_DEV_HEADER_AUTH=false`) and must never be enabled in production.
  - Every REST query and Server-Sent Events (`GET /api/v1/sse`) fan-out enforces hierarchical authority isolation (**Tenant**: `owner > member`; **Group**: `group_owner > collaborator > reader`; **Repo**: `owner > reader`) and emits `resync` snapshots immediately when a connected principal's permissions change.
- **Automatic Secret Redaction & Prototype Pollution Protection (CWE-532 / CWE-1321)**:
  - Before any ingested stream payload hits disk or fans out over SSE, `src/core/redactor.ts` deterministically scrubs PEM/PGP private keys, `n1b_*` Bridge tokens, AWS (`AKIA`/`ASIA`), GitHub (`gh*`/`github_pat_`), GitLab (`glpat-`/`gloas-`/`glrt-`), npm, Anthropic, OpenAI, Google, Slack, and Stripe keys, JWTs, Bearer headers, and credentialed URIs.
  - Forbidden record keys (`__proto__`, `prototype`, `constructor`, `toString`, `valueOf`, `hasOwnProperty`) are rejected by `isSafeRecordKey`.
- **100% Non-Blocking Pipeline & Backpressure Resource Exhaustion Controls (CWE-400)**:
  - Zero synchronous filesystem I/O (`fs.*Sync`) anywhere under `src/`; concurrent mutations serialize asynchronously via `AsyncWriteQueue`.
  - SSE fan-out (`src/sse/sse-hub.ts`) enforces per-client bounded queues (`BRIDGE_SSE_MAX_CLIENT_QUEUE`, default 256) and coalesces slow/stalled clients into a single `resync` snapshot on socket drain so slow subscribers cannot exhaust server memory or block healthy consumers.
- **Supply Chain Integrity, CI/CD & Container Hardening**:
  - Production runtime depends solely on `zod` and the Node.js 22 standard library, locked by `package-lock.json`, audited on every CI run (`npm audit --audit-level=high`), checked on every PR (`actions/dependency-review-action`), and kept current via Dependabot with supply-chain cooldowns (`npm`, `github-actions`, `docker`).
  - Every GitHub Actions workflow enforces explicit minimal `permissions:`, `timeout-minutes:`, `persist-credentials: false`, immutable 40-char commit SHA pinning verified against upstream tags (`scripts/verify-workflows.mjs`), static analysis via `zizmor` and CodeQL (`javascript-typescript` + `actions`), StepSecurity Harden-Runner runtime monitoring, and OpenSSF Scorecard.
  - Releases publish via npm OIDC Trusted Publishing with SLSA provenance (`--provenance`), CycloneDX SBOM (`sbom.cdx.json`), SHA-256 checksums, and GitHub Artifact Attestations (`actions/attest-build-provenance`).
  - Container image builds from a SHA-256 digest-pinned Node 22 Alpine base with `tini` PID-1 init, root-owned read-only `/app`, non-root `USER node`, `STOPSIGNAL SIGTERM`, `HEALTHCHECK`, Trivy container CVE scanning, and CI runtime verification under `--read-only --cap-drop=ALL --security-opt=no-new-privileges`.

## Reporting a Vulnerability

**Do not open a public GitHub issue for unpatched security vulnerabilities.**

Please report vulnerabilities privately using [GitHub Private Vulnerability Reporting](https://github.com/Shadow-Software-Platform/numberone-bridge/security/advisories/new) so maintainers can coordinate a fix and advisory before public disclosure.
