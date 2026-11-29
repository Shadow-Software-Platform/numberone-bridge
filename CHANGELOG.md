# Changelog

All notable changes to **Number One Bridge (`@shadow-software-platform/numberone-bridge`)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Portable Number One (`n1`) Git hooks under `.githooks/` (`post-commit`, `post-checkout`, `post-merge`, `pre-push` with local workflow-integrity gate), `scripts/install-n1-hooks.sh`, and portable AI harness instructions (`AGENTS.md`, `CLAUDE.md`, `.cursor/rules/numberone.mdc`, `.github/copilot-instructions.md`).
- Hardened GitHub Actions security and release suite matching and extending `Shadow-Software-Platform/numberone`:
  - `ci.yml`: StepSecurity Harden-Runner, `verify:workflows` supply-chain gate, ESM tarball smoke test, read-only container `/api/v1/health` liveness test, and Trivy container vulnerability scanning.
  - `codeql.yml` + `.github/codeql/codeql-config.yml`: CodeQL analysis for both `javascript-typescript` and GitHub `actions`.
  - `dependency-review.yml`: PR vulnerability and license compliance gate.
  - `dependabot.yml` + `dependabot-triage.yml`: Weekly npm, GitHub Actions (with CodeQL lockstep group), and Docker updates with supply-chain cooldowns and cryptographic commit/tag provenance triage.
  - `workflow-security.yml` + `.github/zizmor.yml`: Static GitHub Actions security analysis with explicit publisher allowlist.
  - `scorecard.yml`: OpenSSF Scorecard supply-chain posture workflow.
  - `release.yml`: npm OIDC Trusted Publishing with SLSA provenance, CycloneDX SBOM generation, SHA-256 checksums, and GitHub Artifact Attestations.
- Governance & operations tooling: `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SUPPORT.md`, `.github/CODEOWNERS`, `.github/PULL_REQUEST_TEMPLATE.md`, `.github/ISSUE_TEMPLATE/`, `scripts/verify-workflows.mjs`, `scripts/pr-automation.mjs`, `scripts/configure-github.sh`, `scripts/rollback.sh`, and `docs/PLATFORM_SECURITY_HARDENING.md`.
- Migrated repository metadata and npm scope from `@onimurasame/numberone-bridge` to `@shadow-software-platform/numberone-bridge`.

## [0.1.0] - 2026-11-27

### Added
- Initial event-sourced, non-blocking Number One Bridge with segmented SHA-256 hash-chained NDJSON journal, hierarchical Tenant/Group/Repo RBAC, event-sourced bearer tokens, backpressure-safe real-time SSE hub, workspace connector (`n1-bridge connect`), and bundled zero-build telemetry UI.
