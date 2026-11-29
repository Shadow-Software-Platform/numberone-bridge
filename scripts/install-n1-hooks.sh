#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Number One Bridge — Portable Git Hooks & Number One (n1) Workspace Setup
# ==============================================================================
# Configures `git config core.hooksPath .githooks` so every clone runs portable
# Number One lifecycle hooks and the pre-push workflow-integrity gate.
# Pass `--attach` to also attach the local `.numberone/` System of Record via
# `@shadow-software-platform/numberone` (preserving portable `.githooks/`).
#
# Usage:
#   ./scripts/install-n1-hooks.sh [--attach]
# ==============================================================================

ATTACH=0
for arg in "$@"; do
  case "$arg" in
    --attach) ATTACH=1 ;;
    -h|--help)
      sed -n '4,14p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

chmod +x .githooks/post-commit .githooks/post-checkout .githooks/post-merge .githooks/pre-push
git config core.hooksPath .githooks
echo "[n1-hooks] Configured git core.hooksPath=.githooks"

if [[ "$ATTACH" -eq 1 ]]; then
  if command -v n1 >/dev/null 2>&1; then
    N1_BIN="n1"
  elif command -v numberone >/dev/null 2>&1; then
    N1_BIN="numberone"
  else
    echo "[n1-hooks] 'n1' CLI not found on PATH. Install it once with:" >&2
    echo "  npm install -g @shadow-software-platform/numberone" >&2
    exit 1
  fi

  # Attach local .numberone/ System of Record without overwriting portable .githooks/ or shims
  "$N1_BIN" attach "$REPO_ROOT" --name "numberone-bridge" --no-hooks --no-shims --json >/dev/null
  "$N1_BIN" verify --workspace "$REPO_ROOT" --local-only --json >/dev/null
  echo "[n1-hooks] Attached and verified Number One (.numberone/) in ${REPO_ROOT}"
fi
