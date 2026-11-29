# Contributing to Number One Bridge (`n1-bridge`)

Thank you for contributing to **Number One Bridge** — the event-sourced, non-blocking aggregation bridge and real-time Server-Sent Events (SSE) control plane for `@shadow-software-platform/numberone` streams.

## Core Engineering Mandates

1. **Zero Mocks, Zero Theatrics, Deterministic Verification**:
   - Every capability must operate on real data structures, real SHA-256 hash chains, real HTTP/SSE sockets, and real async filesystem operations.
   - Never weaken tests or hardcode fake pass outputs.
2. **100% Non-Blocking I/O (`src/`)**:
   - Zero synchronous filesystem I/O (`fs.*Sync`) anywhere under `src/`. All reads, writes, rotations, and journal replays must use `node:fs/promises` and async streams serialized through `AsyncWriteQueue`.
3. **Event-Sourcing Determinism & Hierarchical RBAC**:
   - Every mutation must be persisted as an immutable, SHA-256 hash-chained `BridgeEvent` so projections rebuild deterministically from seq 1.
   - Preserve strict hierarchical RBAC precedence (**Tenant**: `owner > member`; **Group**: `group_owner > collaborator > reader`; **Repo**: `owner > reader`) across both REST responses and SSE fan-out.
4. **Security & Supply-Chain Hardening**:
   - Route all ingested payloads through the deterministic secret redactor (`src/core/redactor.ts`).
   - Pin every GitHub Actions `uses:` step to a full 40-character commit SHA with exact `# vX.Y.Z` tag comments, `persist-credentials: false`, explicit minimal `permissions:`, and explicit `timeout-minutes:`.
   - Pin every `Dockerfile` base image by immutable `@sha256:` digest.

## Local Development Workflow

```bash
# Install exact locked dependencies
npm ci

# Install portable Number One Git hooks (.githooks/)
npm run hooks:install

# Optional: attach Number One (@shadow-software-platform/numberone) System of Record
npm run n1:attach

# Typecheck both src/ and tests/
npm run typecheck

# Compile TypeScript ESM output to dist/
npm run build

# Run full Vitest suite
npm test

# Audit dependencies
npm audit --audit-level=high

# Verify GitHub Actions SHA pinning, permissions, CodeQL lockstep, Dependabot & Dockerfile digests
npm run verify:workflows
```

## Pull Request Process

1. Create a focused feature branch from `master`.
2. Ensure `npm run typecheck`, `npm run build`, `npm test`, `npm audit --audit-level=high`, and `npm run verify:workflows` all pass locally.
3. Open a Pull Request using `.github/PULL_REQUEST_TEMPLATE.md`.

## Licensing & Contributions

Number One Bridge is licensed under the **GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`)** (see [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE)). By submitting a pull request or other contribution to this repository, you agree that your contribution is licensed under the same `AGPL-3.0-or-later` terms so Number One Bridge and all derivative works remain free and open source.
