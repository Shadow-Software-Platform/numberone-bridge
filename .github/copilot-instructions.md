# GitHub Copilot Workspace Instructions

<!-- NUMBERONE:BEGIN -->
## Number One — System of Record (numberone-bridge)

This workspace maintains an event-sourced System of Record in `.numberone/`.

### Precedence & Workflow Rules
1. **SoR Invariants (`L1`) and Active Directives (`L2`) supersede local session context (`L4`)** whenever they conflict.
2. **Consult institutional memory before changing files**: run `n1 brief` / `n1 consult` (or MCP `get_authoritative_brief` / `consult_number_one`) to avoid repeating documented dead ends.
3. **Arbitrate high-impact changes**: run `n1 arbitrate` (or MCP `arbitrate_action`) and `n1 party` before architectural, security, infrastructure, or release changes.
4. **Record intermediate context**: log rejected approaches (`n1 dead-end`), reasoning (`n1 think`), lessons (`n1 lesson`), and decisions (`n1 decision`).
5. **Run verification commands via `n1 exec -- <cmd>`** so crashes and subsequent fixes are correlated into verified lessons.
6. **Stay synced via the real-time Bridge**: subscribe to `numberone://lessons`, `numberone://updates`, `numberone://agents`, and `numberone://task-streams` over MCP (or inspect `.numberone/bridge/feed.md` / `n1 bridge subscribe`) to receive newly produced lessons, agents, task streams, and Number One release updates immediately.
7. **Enrich every starting chat, subagent & spawned subprocess**: check `$N1_CONTEXT_FILE` / `$N1_BRIEF_FILE` (or MCP `get_enrichment_context`) at startup, spawn subprocesses via `n1 spawn -- <cmd>` (or enable transparent interception via `eval "$(n1 hook env --intercept)"`), and report subagent & task stream lifecycle via MCP `register_agent` / `emit_task_stream_event` so every child process is enriched with Number One data and produced seamlessly to Bridge.
8. **Never release or deploy features without automated testing suites**: every feature, API route, UI workflow, and deployment/upgrade script MUST include committed unit, integration, and end-to-end automated tests verified green in CI before merge or release.
<!-- NUMBERONE:END -->

## Repository Standing Mandate (`numberone-bridge`)

Always when working on `Shadow-Software-Platform/numberone-bridge`:
1. **Continuously check and address ALL open pull requests**: inspect `gh pr list -R Shadow-Software-Platform/numberone-bridge --state open`, review diffs, resolve review threads and conflicts, fix failing checks, and merge cleanly once green.
2. **Continuously check and address ALL security and quality items**:
   - Verify 0 CodeQL security & quality alerts (`security-extended` + `security-and-quality` with `.github/codeql/codeql-config.yml`, via CI and/or local `node scripts/preflight.mjs --codeql`).
   - Verify 0 dependency vulnerabilities (`npm audit --audit-level=high`), 0 Dependabot/Dependency Review regressions, 0 zizmor workflow alerts, and 100% SHA-pinned workflows & `@sha256:`-pinned Dockerfiles (`npm run verify:workflows` / `node scripts/verify-workflows.mjs --verify-remote-tags`).
   - Verify all GitHub Actions workflows on PRs and `master` (`CI`, `CodeQL Security Analysis`, `Dependency Review`, `Dependabot PR Triage & Provenance Gate`, `Workflow Security Audit (zizmor)`, `OpenSSF Scorecard`) are green with zero `startup_failure` or failing runs.
   - Verify `npm run preflight` passes with zero errors.
3. **Never leave security, quality, or PR regressions unaddressed**: fix root causes (never suppress first-party alerts or weaken tests) and keep the entire repository green on every change.
