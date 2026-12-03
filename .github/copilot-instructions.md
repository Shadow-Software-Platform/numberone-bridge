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
