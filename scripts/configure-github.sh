#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Number One Bridge (n1-bridge) — Hardened GitHub Repository Governance Script
# ==============================================================================
# Configures Shadow-Software-Platform/numberone-bridge to match and exceed
# Shadow-Software-Platform/numberone's security baseline:
#   - Core hygiene (Issues, Discussions, Projects, auto-merge, delete-branch-on-merge)
#   - Dependabot alerts, automated security fixes, private vulnerability reporting
#   - Secret scanning + push protection + non-provider patterns + validity checks
#   - Least-privilege GitHub Actions default GITHUB_TOKEN (read-only, no PR approval)
#   - Protected `npm` deployment environment restricted to master/main & v*.*.* tags
#   - Number One & Bridge Crew label taxonomy + milestone
#   - Default-branch ruleset (CI + CodeQL + Dependency Review + CODEOWNERS + linear history)
#   - Immutable release tag ruleset protecting refs/tags/v*.*.*
#
# Usage:
#   ./scripts/configure-github.sh [--repo owner/repo] [--require-signed-commits] [--dry-run]
# ==============================================================================

TARGET_REPO="Shadow-Software-Platform/numberone-bridge"
REQUIRE_SIGNED_COMMITS=0
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      TARGET_REPO="$2"
      shift 2
      ;;
    --require-signed-commits)
      REQUIRE_SIGNED_COMMITS=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--repo owner/repo] [--require-signed-commits] [--dry-run]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

OWNER="${TARGET_REPO%%/*}"
REPO="${TARGET_REPO#*/}"
HOMEPAGE="https://github.com/${TARGET_REPO}"
DESCRIPTION="Event-sourced, non-blocking aggregation bridge and real-time SSE control plane for Number One (n1) streams — grouped by Tenant, Group, and Owner with hierarchical RBAC."

log() {
  printf '[n1-bridge-github] %s\n' "$*"
}

run_gh() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] gh'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  gh "$@"
}

if [[ "$DRY_RUN" -eq 0 ]]; then
  if ! command -v gh >/dev/null 2>&1; then
    echo "Error: GitHub CLI (gh) is required on PATH." >&2
    exit 1
  fi
  gh auth status >/dev/null
fi

# 1. Core Repository Settings
log "Configuring core repository settings on ${TARGET_REPO}..."
run_gh api -X PATCH "repos/${TARGET_REPO}" \
  -f name="$REPO" \
  -f description="$DESCRIPTION" \
  -f homepage="$HOMEPAGE" \
  -F private=false \
  -F has_issues=true \
  -F has_projects=true \
  -F has_discussions=true \
  -F has_wiki=false \
  -F allow_squash_merge=true \
  -F allow_merge_commit=true \
  -F allow_rebase_merge=true \
  -F allow_auto_merge=true \
  -F delete_branch_on_merge=true \
  -f squash_merge_commit_title="PR_TITLE" \
  -f squash_merge_commit_message="PR_BODY"

# 2. Repository Topics
log "Configuring repository topics..."
TOPICS_PAYLOAD='{"names":["numberone","event-sourcing","cqrs","sse","server-sent-events","non-blocking","multi-tenant","rbac","devsecops","typescript","observability"]}'
if [[ "$DRY_RUN" -eq 1 ]]; then
  log "[dry-run] PUT repos/${TARGET_REPO}/topics -> ${TOPICS_PAYLOAD}"
else
  printf '%s' "$TOPICS_PAYLOAD" | gh api -X PUT "repos/${TARGET_REPO}/topics" --input - >/dev/null
fi

# 3. GitHub Security Features (Dependabot, Private Vulnerability Reporting, Full Secret Scanning Suite)
log "Enabling GitHub Security features (Dependabot alerts/fixes, PVR, secret scanning + push protection + validity checks)..."
run_gh api -X PUT "repos/${TARGET_REPO}/vulnerability-alerts" || true
run_gh api -X PUT "repos/${TARGET_REPO}/automated-security-fixes" || true
run_gh api -X PUT "repos/${TARGET_REPO}/private-vulnerability-reporting" || true

SEC_PAYLOAD='{
  "security_and_analysis": {
    "secret_scanning": { "status": "enabled" },
    "secret_scanning_push_protection": { "status": "enabled" },
    "secret_scanning_non_provider_patterns": { "status": "enabled" },
    "secret_scanning_validity_checks": { "status": "enabled" }
  }
}'
if [[ "$DRY_RUN" -eq 1 ]]; then
  log "[dry-run] PATCH repos/${TARGET_REPO} security_and_analysis"
else
  printf '%s' "$SEC_PAYLOAD" | gh api -X PATCH "repos/${TARGET_REPO}" --input - >/dev/null 2>&1 || \
    log "Note: Full secret_scanning_non_provider_patterns/validity_checks skipped; trying core secret_scanning + push_protection..." && \
    printf '%s' '{"security_and_analysis":{"secret_scanning":{"status":"enabled"},"secret_scanning_push_protection":{"status":"enabled"}}}' | gh api -X PATCH "repos/${TARGET_REPO}" --input - >/dev/null 2>&1 || \
    log "Note: secret_scanning API toggle skipped or already managed at org level."
fi

# 4. Least-Privilege GitHub Actions Workflow Token Defaults
log "Setting least-privilege GitHub Actions workflow permissions (default=read, can_approve_pull_request_reviews=false)..."
ACTIONS_WF_PAYLOAD='{"default_workflow_permissions":"read","can_approve_pull_request_reviews":false}'
if [[ "$DRY_RUN" -eq 1 ]]; then
  log "[dry-run] PUT repos/${TARGET_REPO}/actions/permissions/workflow -> ${ACTIONS_WF_PAYLOAD}"
else
  printf '%s' "$ACTIONS_WF_PAYLOAD" | gh api -X PUT "repos/${TARGET_REPO}/actions/permissions/workflow" --input - >/dev/null 2>&1 || \
    log "Note: Could not update actions workflow default permissions via API (may be enforced at org level)."
fi

# 5. Provision & Lock Down `npm` Deployment Environment for OIDC Trusted Publishing
log "Ensuring protected 'npm' deployment environment exists (restricted to master/main and v*.*.* tags)..."
ENV_PAYLOAD='{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
if [[ "$DRY_RUN" -eq 1 ]]; then
  log "[dry-run] PUT repos/${TARGET_REPO}/environments/npm -> ${ENV_PAYLOAD}"
else
  if printf '%s' "$ENV_PAYLOAD" | gh api -X PUT "repos/${TARGET_REPO}/environments/npm" --input - >/dev/null 2>&1; then
    EXISTING_POLICIES="$(gh api "repos/${TARGET_REPO}/environments/npm/deployment-branch-policies" --jq '.branch_policies[] | "\(.type):\(.name)"' 2>/dev/null || true)"
    for pol in "branch:master" "branch:main" "tag:v*.*.*"; do
      if ! printf '%s\n' "$EXISTING_POLICIES" | grep -Fxq "$pol"; then
        ptype="${pol%%:*}"
        pname="${pol#*:}"
        gh api -X POST "repos/${TARGET_REPO}/environments/npm/deployment-branch-policies" \
          -f name="$pname" -f type="$ptype" >/dev/null 2>&1 || true
      fi
    done
  else
    gh api -X PUT "repos/${TARGET_REPO}/environments/npm" >/dev/null 2>&1 || \
      log "Note: Could not provision 'npm' deployment environment via API."
  fi
fi

# 6. Synchronize Number One & Bridge Crew Labels
log "Synchronizing Number One & Bridge Crew label taxonomy..."
LABELS=(
  "n1:managed|1d76db|Managed by Number One distributed System of Record"
  "n1:lesson|5319e7|Number One institutional Lesson Learned"
  "n1:directive|b60205|Number One authoritative Directive"
  "n1:decision|0e8a16|Number One Architecture/Process Decision (ADR)"
  "n1:crash|d93f0b|Workspace execution crash tracked by Number One"
  "n1:ruling|fbca04|Bridge Crew Party Mode consensus or arbitration ruling"
  "n1:officer:engineering|0052cc|Owned by Number One Engineering Officer"
  "n1:officer:security|e11d48|Owned by Number One Security Officer"
  "n1:officer:bridge|059669|Owned by Number One Bridge Officer"
  "n1:priority:critical|b60205|Critical priority work item"
  "n1:priority:high|d93f0b|High priority work item"
  "n1:priority:medium|fbca04|Medium priority work item"
  "n1:priority:low|0e8a16|Low priority work item"
  "n1:kind:bug|d73a4a|Deterministic defect or regression"
  "n1:kind:story|a2eeef|Scrum story or capability enhancement"
  "documentation|0075ca|Documentation, API contracts, and platform guides"
  "dependencies|0366d6|Automated dependency updates"
  "github-actions|000000|CI/CD and GitHub Actions workflows"
  "npm|cb3837|npm package dependency updates"
  "docker|2496ed|Container base-image and Docker updates"
  "automerge-eligible|0e8a16|Dependabot PR passed policy & provenance checks; ready for CODEOWNER approval and squash-merge"
  "manual-review-required|d93f0b|PR requires explicit manual review before merge"
)

for entry in "${LABELS[@]}"; do
  IFS='|' read -r lname lcolor ldesc <<< "$entry"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] upsert label '${lname}' (#${lcolor})"
  else
    gh label create "$lname" -R "$TARGET_REPO" --color "$lcolor" --description "$ldesc" --force >/dev/null
  fi
done

# 7. Ensure Initial v0.1.0 Milestone Exists
log "Ensuring v0.1.0 milestone exists..."
if [[ "$DRY_RUN" -eq 1 ]]; then
  log "[dry-run] POST repos/${TARGET_REPO}/milestones title='v0.1.0 — Hardened Event-Sourced Bridge'"
else
  EXISTING_MS="$(gh api "repos/${TARGET_REPO}/milestones?state=all" --jq '.[].title' 2>/dev/null || true)"
  if ! printf '%s\n' "$EXISTING_MS" | grep -Fxq "v0.1.0 — Hardened Event-Sourced Bridge"; then
    gh api -X POST "repos/${TARGET_REPO}/milestones" \
      -f title="v0.1.0 — Hardened Event-Sourced Bridge" \
      -f state="open" \
      -f description="Initial hardened release of Number One Bridge with event-sourced journal, hierarchical RBAC, real-time SSE, and full supply-chain governance." >/dev/null
  fi
fi

# 8. Configure Default-Branch Repository Ruleset
log "Configuring Default Branch Repository Ruleset ('Number One Bridge Default Branch Governance')..."
EXTRA_RULES=""
if [[ "$REQUIRE_SIGNED_COMMITS" -eq 1 ]]; then
  EXTRA_RULES=', { "type": "required_signatures" }'
fi

BRANCH_RULESET_JSON="{
  \"name\": \"Number One Bridge Default Branch Governance\",
  \"target\": \"branch\",
  \"enforcement\": \"active\",
  \"conditions\": {
    \"ref_name\": {
      \"include\": [\"~DEFAULT_BRANCH\"],
      \"exclude\": []
    }
  },
  \"rules\": [
    { \"type\": \"deletion\" },
    { \"type\": \"non_fast_forward\" },
    { \"type\": \"required_linear_history\" }${EXTRA_RULES},
    {
      \"type\": \"pull_request\",
      \"parameters\": {
        \"dismiss_stale_reviews_on_push\": true,
        \"require_code_owner_review\": true,
        \"require_last_push_approval\": false,
        \"required_approving_review_count\": 0,
        \"required_review_thread_resolution\": true
      }
    },
    {
      \"type\": \"required_status_checks\",
      \"parameters\": {
        \"strict_required_status_checks_policy\": false,
        \"required_status_checks\": [
          { \"context\": \"verify\" },
          { \"context\": \"Analyze (javascript-typescript)\" },
          { \"context\": \"dependency-review\" }
        ]
      }
    }
  ]
}"

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "[dry-run] upsert branch ruleset 'Number One Bridge Default Branch Governance'"
else
  EXISTING_RS_ID="$(gh api "repos/${TARGET_REPO}/rulesets" --jq '.[] | select(.name == "Number One Bridge Default Branch Governance") | .id' 2>/dev/null | head -n 1 || true)"
  if [[ -n "$EXISTING_RS_ID" ]]; then
    printf '%s' "$BRANCH_RULESET_JSON" | gh api -X PUT "repos/${TARGET_REPO}/rulesets/${EXISTING_RS_ID}" --input - >/dev/null
  else
    printf '%s' "$BRANCH_RULESET_JSON" | gh api -X POST "repos/${TARGET_REPO}/rulesets" --input - >/dev/null
  fi
fi

# 9. Configure Immutable Release Tags Ruleset (protects v*.*.* from deletion & force-updates)
log "Configuring Immutable Release Tags Ruleset ('Number One Bridge Immutable Release Tags')..."
TAG_RULESET_JSON='{
  "name": "Number One Bridge Immutable Release Tags",
  "target": "tag",
  "enforcement": "active",
  "conditions": {
    "ref_name": {
      "include": ["refs/tags/v*.*.*"],
      "exclude": []
    }
  },
  "rules": [
    { "type": "deletion" },
    { "type": "update" },
    { "type": "non_fast_forward" }
  ]
}'

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "[dry-run] upsert tag ruleset 'Number One Bridge Immutable Release Tags'"
else
  EXISTING_TAG_RS_ID="$(gh api "repos/${TARGET_REPO}/rulesets" --jq '.[] | select(.name == "Number One Bridge Immutable Release Tags") | .id' 2>/dev/null | head -n 1 || true)"
  if [[ -n "$EXISTING_TAG_RS_ID" ]]; then
    printf '%s' "$TAG_RULESET_JSON" | gh api -X PUT "repos/${TARGET_REPO}/rulesets/${EXISTING_TAG_RS_ID}" --input - >/dev/null
  else
    printf '%s' "$TAG_RULESET_JSON" | gh api -X POST "repos/${TARGET_REPO}/rulesets" --input - >/dev/null
  fi
fi

log "GitHub security & governance configuration complete for ${TARGET_REPO}."
