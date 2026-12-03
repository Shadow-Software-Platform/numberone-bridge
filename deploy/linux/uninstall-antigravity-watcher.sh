#!/usr/bin/env bash
set -euo pipefail

SERVICE_NAME="${SERVICE_NAME:-numberone-antigravity-watcher}"
CONF_DIR="${CONF_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/numberone-bridge}"
STATE_FILE="${ANTIGRAVITY_STATE_FILE:-${CONF_DIR}/antigravity-watcher-state.json}"
PURGE_STATE="${PURGE_STATE:-false}"

UNIT_PATH="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/${SERVICE_NAME}.service"

if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  systemctl --user disable --now "${SERVICE_NAME}.service" || true
fi

rm -f "${UNIT_PATH}"

if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  systemctl --user daemon-reload || true
fi

if [[ "${PURGE_STATE}" == "true" ]]; then
  rm -f "${STATE_FILE}"
  echo "[n1-bridge] Removed watcher checkpoint state ${STATE_FILE}."
fi

echo "[n1-bridge] Antigravity watcher '${SERVICE_NAME}.service' uninstalled."
