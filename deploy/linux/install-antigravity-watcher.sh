#!/usr/bin/env bash
set -euo pipefail

# Number One Bridge — Antigravity Chat Transcript Watcher (Linux systemd --user installer)
# Tails ~/.gemini/antigravity/brain and ~/.gemini/jetski/brain transcript.jsonl files
# and streams redacted chat turns & thinking events into Number One Bridge in the background.

SERVICE_NAME="${SERVICE_NAME:-numberone-antigravity-watcher}"
CONF_DIR="${CONF_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/numberone-bridge}"
TENANT_ENV_FILE="${TENANT_ENV_FILE:-${CONF_DIR}/tenant.env}"
ENV_FILE="${ENV_FILE:-${CONF_DIR}/antigravity-watcher.env}"
STATE_FILE="${ANTIGRAVITY_STATE_FILE:-${CONF_DIR}/antigravity-watcher-state.json}"
BRAIN_DIRS="${ANTIGRAVITY_BRAIN_DIR:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

if [[ "${EUID}" -eq 0 ]]; then
  echo "Error: run install-antigravity-watcher.sh as your normal user (not root/sudo) so systemd --user can watch your ~/.gemini transcripts." >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: Node.js >= 22 is required and was not found on PATH." >&2
  exit 1
fi

NODE_MAJOR="$("${NODE_BIN}" -p "process.versions.node.split('.')[0]")"
if [[ "${NODE_MAJOR}" -lt 22 ]]; then
  echo "Error: Node.js >= 22 is required (found v${NODE_MAJOR} at ${NODE_BIN})." >&2
  exit 1
fi

CLI_SCRIPT=""
if [[ -f "${REPO_ROOT}/dist/cli.js" ]]; then
  CLI_SCRIPT="${REPO_ROOT}/dist/cli.js"
elif [[ -f "/opt/numberone-bridge/dist/cli.js" ]]; then
  CLI_SCRIPT="/opt/numberone-bridge/dist/cli.js"
elif command -v n1-bridge >/dev/null 2>&1; then
  CLI_SCRIPT="$(readlink -f "$(command -v n1-bridge)")"
fi

if [[ -z "${CLI_SCRIPT}" || ! -f "${CLI_SCRIPT}" ]]; then
  echo "Error: dist/cli.js not found. Run 'npm ci && npm run build' first." >&2
  exit 1
fi

mkdir -p "${CONF_DIR}"
chmod 0700 "${CONF_DIR}"

# Preserve explicit env overrides while loading defaults from existing tenant.env / watcher env
OVERRIDE_URL="${BRIDGE_URL:-}"
OVERRIDE_TOKEN="${BRIDGE_TOKEN:-}"
OVERRIDE_REPO_ID="${BRIDGE_REPO_ID:-${REPO_ANTIGRAVITY_CHATS_ID:-}}"
OVERRIDE_PRINCIPAL="${BRIDGE_PRINCIPAL:-}"
OVERRIDE_FROM_END="${ANTIGRAVITY_FROM_END:-}"

if [[ -f "${TENANT_ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  set -a
  source "${TENANT_ENV_FILE}"
  set +a
fi

if [[ -f "${ENV_FILE}" && "${ENV_FILE}" != "${TENANT_ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  set -a
  source "${ENV_FILE}"
  set +a
fi

FINAL_URL="${OVERRIDE_URL:-${BRIDGE_URL:-}}"
FINAL_TOKEN="${OVERRIDE_TOKEN:-${BRIDGE_TOKEN:-}}"
FINAL_REPO_ID="${OVERRIDE_REPO_ID:-${BRIDGE_REPO_ID:-${REPO_ANTIGRAVITY_CHATS_ID:-}}}"
FINAL_PRINCIPAL="${OVERRIDE_PRINCIPAL:-${BRIDGE_PRINCIPAL:-user:${USER}}}"
FINAL_FROM_END="${OVERRIDE_FROM_END:-${ANTIGRAVITY_FROM_END:-false}}"

# Auto-discover saved credentials from ~/.numberone/credentials.json (created by `n1 bridge login` / `n1-bridge login`)
CREDS_FILE="${N1_PROFILE_DIR:-$HOME/.numberone}/credentials.json"
if [[ ( -z "${FINAL_URL}" || -z "${FINAL_TOKEN}" ) && -f "${CREDS_FILE}" && ! -L "${CREDS_FILE}" ]]; then
  RESOLVED_PAIR="$("${NODE_BIN}" -e "
    const fs = require('node:fs');
    const file = process.argv[1];
    const wantUrl = (process.argv[2] || '').trim();
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const bridges = data && typeof data.bridges === 'object' && data.bridges ? data.bridges : {};
      const norm = (u) => {
        try {
          const p = new URL(u);
          let pn = p.pathname;
          while (pn.endsWith('/')) pn = pn.slice(0, -1);
          return p.origin + pn;
        } catch { return ''; }
      };
      const key = wantUrl ? norm(wantUrl) : (data.defaultBridgeUrl ? norm(data.defaultBridgeUrl) : Object.keys(bridges)[0] || '');
      const entry = key ? bridges[key] : null;
      if (entry && entry.token) {
        process.stdout.write((wantUrl || entry.bridgeUrl || key) + '\t' + entry.token);
      }
    } catch {}
  " "${CREDS_FILE}" "${FINAL_URL}" 2>/dev/null || true)"
  if [[ -n "${RESOLVED_PAIR}" ]]; then
    IFS=$'\t' read -r CREDS_URL CREDS_TOKEN <<< "${RESOLVED_PAIR}"
    FINAL_URL="${FINAL_URL:-${CREDS_URL}}"
    FINAL_TOKEN="${FINAL_TOKEN:-${CREDS_TOKEN}}"
    echo "[n1-bridge] Loaded saved Bridge credentials from ${CREDS_FILE} (no manual token needed)."
  fi
fi

if [[ -z "${FINAL_URL}" || -z "${FINAL_TOKEN}" || -z "${FINAL_REPO_ID}" ]]; then
  echo "Error: BRIDGE_URL, BRIDGE_TOKEN, and BRIDGE_REPO_ID (or REPO_ANTIGRAVITY_CHATS_ID) are required." >&2
  echo "Run 'n1 bridge login --bridge-url http://<host>:8080' once to save credentials automatically, or pass:" >&2
  echo "  BRIDGE_URL=http://192.168.1.171:8080 BRIDGE_TOKEN=n1b_... BRIDGE_REPO_ID=rep_... $0" >&2
  exit 1
fi

cat > "${ENV_FILE}" <<EOF
BRIDGE_URL=${FINAL_URL}
BRIDGE_TOKEN=${FINAL_TOKEN}
BRIDGE_PRINCIPAL=${FINAL_PRINCIPAL}
BRIDGE_REPO_ID=${FINAL_REPO_ID}
REPO_ANTIGRAVITY_CHATS_ID=${FINAL_REPO_ID}
ANTIGRAVITY_STATE_FILE=${STATE_FILE}
ANTIGRAVITY_FROM_END=${FINAL_FROM_END}
EOF
if [[ -n "${BRAIN_DIRS}" ]]; then
  printf 'ANTIGRAVITY_BRAIN_DIR=%s\n' "${BRAIN_DIRS}" >> "${ENV_FILE}"
fi
chmod 0600 "${ENV_FILE}"
echo "[n1-bridge] Wrote watcher configuration to ${ENV_FILE} (mode 0600)."

UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_PATH="${UNIT_DIR}/${SERVICE_NAME}.service"
mkdir -p "${UNIT_DIR}"

PRINT_ARGS=(
  service print-antigravity-systemd
  --service-name "${SERVICE_NAME}"
  --node-bin "${NODE_BIN}"
  --cli-script "${CLI_SCRIPT}"
  --env-file "${ENV_FILE}"
  --state-file "${STATE_FILE}"
)
if [[ -n "${BRAIN_DIRS}" ]]; then
  PRINT_ARGS+=(--brain-dir "${BRAIN_DIRS}")
fi

"${NODE_BIN}" "${CLI_SCRIPT}" "${PRINT_ARGS[@]}" > "${UNIT_PATH}"
chmod 0644 "${UNIT_PATH}"

if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  systemctl --user daemon-reload
  systemctl --user enable "${SERVICE_NAME}.service"
  systemctl --user restart "${SERVICE_NAME}.service"
  echo "[n1-bridge] Background watcher '${SERVICE_NAME}.service' is enabled and restarted."
  echo "[n1-bridge] Check status: systemctl --user status ${SERVICE_NAME}.service"
  echo "[n1-bridge] Follow logs:  journalctl --user -u ${SERVICE_NAME}.service -f"
  echo "[n1-bridge] Tip: run 'sudo loginctl enable-linger ${USER}' so it keeps running even when logged out."
else
  echo "[n1-bridge] Installed systemd user unit at ${UNIT_PATH}, but no active systemd --user bus was detected in this shell." >&2
  echo "[n1-bridge] If over SSH, enable lingering and start it with:" >&2
  echo "  sudo loginctl enable-linger ${USER}" >&2
  echo "  XDG_RUNTIME_DIR=/run/user/\$(id -u) systemctl --user daemon-reload" >&2
  echo "  XDG_RUNTIME_DIR=/run/user/\$(id -u) systemctl --user enable ${SERVICE_NAME}.service" >&2
  echo "  XDG_RUNTIME_DIR=/run/user/\$(id -u) systemctl --user restart ${SERVICE_NAME}.service" >&2
  exit 1
fi
