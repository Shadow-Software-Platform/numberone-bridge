## Summary

<!-- Describe what changed, why it changed, and which event-sourcing, RBAC, SSE, or security invariants are affected. -->

## Related Issues / Directives / ADRs

- Closes #

## Verification & Hardening Gate

- [ ] `npm run typecheck` passes with zero errors (`src/` + `tests/`).
- [ ] `npm run build` succeeds cleanly.
- [ ] `npm test` passes 100% of unit, integration, RBAC, SSE, and workflow integrity suites.
- [ ] `npm audit --audit-level=high` reports 0 vulnerabilities.
- [ ] `npm run verify:workflows` passes (40-char SHA pinning, least-privilege `permissions:`, `persist-credentials: false`, `timeout-minutes`, CodeQL lockstep, Dependabot groups, and `Dockerfile` `@sha256:` pinning).
- [ ] Zero synchronous filesystem I/O (`fs.*Sync`) introduced under `src/`.
- [ ] Documentation (`README.md`, `SECURITY.md`, `CHANGELOG.md`, `docs/`) updated where contracts or operational behavior changed.
