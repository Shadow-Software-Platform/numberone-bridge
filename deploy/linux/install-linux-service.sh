#!/usr/bin/env bash
set -euo pipefail

# Number One Bridge (n1-bridge) & bridge-main-viewer Linux Service Installer
# Supports existing Linux fleets running systemd, OpenRC (Alpine/Gentoo), or SysVinit.

SERVICE_NAME="${SERVICE_NAME:-numberone-bridge}"
SERVICE_USER="${SERVICE_USER:-n1bridge}"
SERVICE_GROUP="${SERVICE_GROUP:-n1bridge}"
INSTALL_DIR="${INSTALL_DIR:-/opt/numberone-bridge}"
DATA_DIR="${DATA_DIR:-/var/lib/numberone-bridge}"
CONF_DIR="${CONF_DIR:-/etc/numberone-bridge}"
LOG_DIR="${LOG_DIR:-/var/log/numberone-bridge}"
BRIDGE_HOST="${BRIDGE_HOST:-0.0.0.0}"
BRIDGE_PORT="${BRIDGE_PORT:-8080}"
BRIDGE_ADMIN_TOKEN="${BRIDGE_ADMIN_TOKEN:-}"
BRIDGE_ADMIN_EMAIL="${BRIDGE_ADMIN_EMAIL:-}"
BRIDGE_ADMIN_EMAILS="${BRIDGE_ADMIN_EMAILS:-}"
BRIDGE_ADMIN_PASSWORD="${BRIDGE_ADMIN_PASSWORD:-}"
BRIDGE_ADMIN_PASSWORD_HASH="${BRIDGE_ADMIN_PASSWORD_HASH:-}"
BRIDGE_LOCAL_AUTH="${BRIDGE_LOCAL_AUTH:-true}"
BRIDGE_GOOGLE_CLIENT_ID="${BRIDGE_GOOGLE_CLIENT_ID:-}"
BRIDGE_GOOGLE_CLIENT_SECRET="${BRIDGE_GOOGLE_CLIENT_SECRET:-}"
BRIDGE_GOOGLE_REDIRECT_URI="${BRIDGE_GOOGLE_REDIRECT_URI:-}"
BRIDGE_GOOGLE_ALLOWED_EMAILS="${BRIDGE_GOOGLE_ALLOWED_EMAILS:-}"
BRIDGE_GOOGLE_ALLOWED_DOMAINS="${BRIDGE_GOOGLE_ALLOWED_DOMAINS:-}"
BRIDGE_GOOGLE_ALLOW_ANY_EMAIL="${BRIDGE_GOOGLE_ALLOW_ANY_EMAIL:-false}"
BRIDGE_OAUTH_SESSION_SECRET="${BRIDGE_OAUTH_SESSION_SECRET:-}"
ENABLE_DEMO="${ENABLE_DEMO:-false}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --admin-email)
      BRIDGE_ADMIN_EMAIL="${2:-}"
      shift 2
      ;;
    --admin-emails)
      BRIDGE_ADMIN_EMAILS="${2:-}"
      shift 2
      ;;
    --admin-password)
      BRIDGE_ADMIN_PASSWORD="${2:-}"
      shift 2
      ;;
    --admin-password-hash)
      BRIDGE_ADMIN_PASSWORD_HASH="${2:-}"
      shift 2
      ;;
    --google-client-id)
      BRIDGE_GOOGLE_CLIENT_ID="${2:-}"
      shift 2
      ;;
    --google-client-secret)
      BRIDGE_GOOGLE_CLIENT_SECRET="${2:-}"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
ENV_FILE="${CONF_DIR}/bridge.env"

# ---- STEP 1 (REQUIRED): Administrator Email ----
# Must be configured first so the administrator can immediately sign in locally
# (or optionally via Google OAuth) and manage Users, Tenants, Categories, and Device Keys.
EFFECTIVE_ADMIN_EMAILS="${BRIDGE_ADMIN_EMAILS:-${BRIDGE_ADMIN_EMAIL}}"
if [[ -z "${EFFECTIVE_ADMIN_EMAILS}" && -f "${ENV_FILE}" ]]; then
  EXISTING_ADMINS="$(grep -E '^BRIDGE_ADMIN_EMAILS=' "${ENV_FILE}" 2>/dev/null | head -n 1 | cut -d= -f2- || true)"
  EFFECTIVE_ADMIN_EMAILS="${EXISTING_ADMINS}"
fi

if [[ -z "${EFFECTIVE_ADMIN_EMAILS}" ]]; then
  if [[ -t 0 ]]; then
    echo "=== Step 1 (Required): Administrator Email (Zero Cloud Required) ==="
    read -r -p "Enter Admin email [onimurasame@gmail.com]: " INPUT_ADMIN_EMAIL
    EFFECTIVE_ADMIN_EMAILS="${INPUT_ADMIN_EMAIL:-onimurasame@gmail.com}"
  else
    echo "Error (Step 1): BRIDGE_ADMIN_EMAIL (or --admin-email / BRIDGE_ADMIN_EMAILS) is required as the first step of installation (e.g. BRIDGE_ADMIN_EMAIL=onimurasame@gmail.com)." >&2
    exit 1
  fi
fi

# Validate every configured admin email address
IFS=',; ' read -r -a ADMIN_EMAIL_ARRAY <<< "${EFFECTIVE_ADMIN_EMAILS}"
VALIDATED_ADMINS=()
for raw_email in "${ADMIN_EMAIL_ARRAY[@]}"; do
  trimmed_email="$(echo "${raw_email}" | tr '[:upper:]' '[:lower:]' | xargs)"
  [[ -z "${trimmed_email}" ]] && continue
  if [[ ! "${trimmed_email}" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]]; then
    echo "Error (Step 1): Invalid admin email address '${trimmed_email}'." >&2
    exit 1
  fi
  VALIDATED_ADMINS+=("${trimmed_email}")
done

if [[ "${#VALIDATED_ADMINS[@]}" -eq 0 ]]; then
  echo "Error (Step 1): At least one valid admin email address is required (e.g. onimurasame@gmail.com)." >&2
  exit 1
fi
BRIDGE_ADMIN_EMAILS="$(IFS=,; echo "${VALIDATED_ADMINS[*]}")"
echo "[n1-bridge] Step 1 complete — Admin email(s): ${BRIDGE_ADMIN_EMAILS}"

# ---- STEP 2: Local Admin Password (Optional at install — or set in browser on first visit) ----
if [[ -z "${BRIDGE_ADMIN_PASSWORD}" && -z "${BRIDGE_ADMIN_PASSWORD_HASH}" && ! -f "${ENV_FILE}" && -t 0 ]]; then
  echo "=== Step 2: Local Admin Password (Device Security Keys enabled automatically) ==="
  read -r -s -p "Enter Local Admin password (min 6 chars, or Enter to set in browser on first visit): " INPUT_ADMIN_PASS
  echo ""
  if [[ -n "${INPUT_ADMIN_PASS}" ]]; then
    if [[ "${#INPUT_ADMIN_PASS}" -lt 6 ]]; then
      echo "Error (Step 2): Password must be at least 6 characters." >&2
      exit 1
    fi
    BRIDGE_ADMIN_PASSWORD="${INPUT_ADMIN_PASS}"
  fi
fi

if [[ "${EUID}" -ne 0 ]]; then
  echo "Error: run install-linux-service.sh as root (e.g. sudo BRIDGE_ADMIN_EMAIL=onimurasame@gmail.com ./deploy/linux/install-linux-service.sh)." >&2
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

if [[ ! -f "${REPO_ROOT}/dist/cli.js" ]]; then
  echo "Error: ${REPO_ROOT}/dist/cli.js not found. Run 'npm ci && npm run build' first." >&2
  exit 1
fi

# Hash plaintext BRIDGE_ADMIN_PASSWORD with Node scrypt so plaintext is never written to bridge.env
if [[ -n "${BRIDGE_ADMIN_PASSWORD}" && -z "${BRIDGE_ADMIN_PASSWORD_HASH}" ]]; then
  if [[ "${#BRIDGE_ADMIN_PASSWORD}" -lt 6 ]]; then
    echo "Error (Step 2): BRIDGE_ADMIN_PASSWORD must be at least 6 characters." >&2
    exit 1
  fi
  BRIDGE_ADMIN_PASSWORD_HASH="$(BRIDGE_PW_INPUT="${BRIDGE_ADMIN_PASSWORD}" "${NODE_BIN}" -e "
    const crypto = require('node:crypto');
    const pw = process.env.BRIDGE_PW_INPUT || '';
    const salt = crypto.randomBytes(16);
    const derived = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    process.stdout.write('scrypt$16384$8$1$' + salt.toString('hex') + '$' + derived.toString('hex'));
  ")"
  unset BRIDGE_ADMIN_PASSWORD
fi

# Create dedicated unprivileged system user
if ! getent group "${SERVICE_GROUP}" >/dev/null 2>&1; then
  if command -v groupadd >/dev/null 2>&1; then
    groupadd --system "${SERVICE_GROUP}"
  else
    addgroup -S "${SERVICE_GROUP}"
  fi
fi

if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --gid "${SERVICE_GROUP}" --home-dir "${DATA_DIR}" --shell /usr/sbin/nologin "${SERVICE_USER}"
  else
    adduser -S -G "${SERVICE_GROUP}" -h "${DATA_DIR}" -s /sbin/nologin "${SERVICE_USER}"
  fi
fi

install -d -m 0755 "${INSTALL_DIR}"
install -d -o "${SERVICE_USER}" -g "${SERVICE_GROUP}" -m 0750 "${DATA_DIR}" "${LOG_DIR}"
install -d -o root -g "${SERVICE_GROUP}" -m 0750 "${CONF_DIR}"

if [[ "${REPO_ROOT}" != "${INSTALL_DIR}" ]]; then
  rm -rf "${INSTALL_DIR}/dist" "${INSTALL_DIR}/ui" "${INSTALL_DIR}/node_modules"
  cp -R "${REPO_ROOT}/dist" "${REPO_ROOT}/ui" "${REPO_ROOT}/package.json" "${REPO_ROOT}/LICENSE" "${REPO_ROOT}/NOTICE" "${INSTALL_DIR}/"
  if [[ -d "${REPO_ROOT}/node_modules" ]]; then
    cp -R "${REPO_ROOT}/node_modules" "${INSTALL_DIR}/"
  fi
fi

chmod 0755 "${INSTALL_DIR}/dist/cli.js" "${INSTALL_DIR}/dist/viewer/cli.js"
ln -sf "${INSTALL_DIR}/dist/cli.js" /usr/local/bin/n1-bridge
ln -sf "${INSTALL_DIR}/dist/cli.js" /usr/local/bin/numberone-bridge
ln -sf "${INSTALL_DIR}/dist/viewer/cli.js" /usr/local/bin/bridge-main-viewer

FORMATTED_PASSWORD_HASH=""
if [[ -n "${BRIDGE_ADMIN_PASSWORD_HASH}" ]]; then
  FORMATTED_PASSWORD_HASH="'${BRIDGE_ADMIN_PASSWORD_HASH}'"
fi

if [[ ! -f "${ENV_FILE}" ]]; then
  if [[ -z "${BRIDGE_ADMIN_TOKEN}" && "${ENABLE_DEMO}" != "true" ]]; then
    BRIDGE_ADMIN_TOKEN="n1b_admin_$("${NODE_BIN}" -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))")"
    echo "[n1-bridge] Generated BRIDGE_ADMIN_TOKEN in ${ENV_FILE} (mode 0640)."
  fi
  cat > "${ENV_FILE}" <<EOF
NODE_ENV=production
BRIDGE_SERVICE_MODE=true
BRIDGE_HOST=${BRIDGE_HOST}
BRIDGE_PORT=${BRIDGE_PORT}
BRIDGE_DATA_DIR=${DATA_DIR}
BRIDGE_SERVE_UI=true
BRIDGE_TRUST_PROXY=true
BRIDGE_LOG_FORMAT=json
BRIDGE_SHUTDOWN_DRAIN_MS=2000
BRIDGE_ADMIN_TOKEN=${BRIDGE_ADMIN_TOKEN}
# Required Step 1 Admin email(s)
BRIDGE_ADMIN_EMAILS=${BRIDGE_ADMIN_EMAILS}
# Local Email + Password & Device Security Keys (default — zero cloud required)
BRIDGE_LOCAL_AUTH=${BRIDGE_LOCAL_AUTH}
BRIDGE_ADMIN_PASSWORD_HASH=${FORMATTED_PASSWORD_HASH}
# Optional Google OAuth (leave blank for 100% local login)
BRIDGE_GOOGLE_CLIENT_ID=${BRIDGE_GOOGLE_CLIENT_ID}
BRIDGE_GOOGLE_CLIENT_SECRET=${BRIDGE_GOOGLE_CLIENT_SECRET}
BRIDGE_GOOGLE_REDIRECT_URI=${BRIDGE_GOOGLE_REDIRECT_URI}
BRIDGE_GOOGLE_ALLOWED_EMAILS=${BRIDGE_GOOGLE_ALLOWED_EMAILS}
BRIDGE_GOOGLE_ALLOWED_DOMAINS=${BRIDGE_GOOGLE_ALLOWED_DOMAINS}
BRIDGE_GOOGLE_ALLOW_ANY_EMAIL=${BRIDGE_GOOGLE_ALLOW_ANY_EMAIL}
BRIDGE_OAUTH_SESSION_SECRET=${BRIDGE_OAUTH_SESSION_SECRET}
BRIDGE_ALLOW_DEV_HEADER_AUTH=${ENABLE_DEMO}
BRIDGE_ENABLE_SIMULATOR=${ENABLE_DEMO}
BRIDGE_DEMO=${ENABLE_DEMO}
EOF
  chown root:"${SERVICE_GROUP}" "${ENV_FILE}"
  chmod 0640 "${ENV_FILE}"
else
  # Upgrade existing bridge.env safely without clobbering BRIDGE_ADMIN_TOKEN or existing settings
  ENV_FILE_PATH="${ENV_FILE}" \
  UPD_ADMIN_EMAILS="${BRIDGE_ADMIN_EMAILS}" \
  UPD_LOCAL_AUTH="${BRIDGE_LOCAL_AUTH}" \
  UPD_PASSWORD_HASH="${FORMATTED_PASSWORD_HASH}" \
  UPD_GOOGLE_CLIENT_ID="${BRIDGE_GOOGLE_CLIENT_ID}" \
  UPD_GOOGLE_CLIENT_SECRET="${BRIDGE_GOOGLE_CLIENT_SECRET}" \
  "${NODE_BIN}" -e "
    const fs = require('node:fs');
    const file = process.env.ENV_FILE_PATH;
    let lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const upsert = (key, val, onlyIfMissing) => {
      const idx = lines.findIndex((l) => l.startsWith(key + '='));
      if (idx >= 0) {
        if (!onlyIfMissing) lines[idx] = key + '=' + val;
      } else {
        lines.push(key + '=' + val);
      }
    };
    if (process.env.UPD_ADMIN_EMAILS) upsert('BRIDGE_ADMIN_EMAILS', process.env.UPD_ADMIN_EMAILS, false);
    if (process.env.UPD_LOCAL_AUTH) upsert('BRIDGE_LOCAL_AUTH', process.env.UPD_LOCAL_AUTH, true);
    if (process.env.UPD_PASSWORD_HASH) upsert('BRIDGE_ADMIN_PASSWORD_HASH', process.env.UPD_PASSWORD_HASH, false);
    if (process.env.UPD_GOOGLE_CLIENT_ID) upsert('BRIDGE_GOOGLE_CLIENT_ID', process.env.UPD_GOOGLE_CLIENT_ID, false);
    if (process.env.UPD_GOOGLE_CLIENT_SECRET) upsert('BRIDGE_GOOGLE_CLIENT_SECRET', process.env.UPD_GOOGLE_CLIENT_SECRET, false);
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  "
  chown root:"${SERVICE_GROUP}" "${ENV_FILE}"
  chmod 0640 "${ENV_FILE}"
  echo "[n1-bridge] Updated existing ${ENV_FILE} with admin email & local auth settings (preserved BRIDGE_ADMIN_TOKEN)."
fi

# Capture any existing running Bridge PID before restarting so upgrade probes confirm a fresh backend loaded
HEALTH_URL="http://127.0.0.1:${BRIDGE_PORT}/api/v1/health/ready"
OLD_PID="$("${NODE_BIN}" -e "fetch(process.argv[1]).then(r=>r.ok?r.json():{}).then(d=>process.stdout.write(d&&d.pid?String(d.pid):'')).catch(()=>{})" "${HEALTH_URL}" 2>/dev/null || true)"

# Detect init system and install/restart service
if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
  UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"
  "${NODE_BIN}" "${INSTALL_DIR}/dist/cli.js" service print-systemd \
    --service-name "${SERVICE_NAME}" \
    --port "${BRIDGE_PORT}" \
    --host "${BRIDGE_HOST}" \
    --data-dir "${DATA_DIR}" \
    --node-bin "${NODE_BIN}" \
    --cli-script "${INSTALL_DIR}/dist/cli.js" \
    --user "${SERVICE_USER}" \
    --group "${SERVICE_GROUP}" \
    --env-file "${ENV_FILE}" \
    --working-dir "${INSTALL_DIR}" > "${UNIT_PATH}"
  chmod 0644 "${UNIT_PATH}"
  systemctl daemon-reload
  systemctl enable "${SERVICE_NAME}.service"
  systemctl restart "${SERVICE_NAME}.service"
elif command -v rc-service >/dev/null 2>&1; then
  INIT_PATH="/etc/init.d/${SERVICE_NAME}"
  "${NODE_BIN}" "${INSTALL_DIR}/dist/cli.js" service print-openrc \
    --port "${BRIDGE_PORT}" \
    --host "${BRIDGE_HOST}" \
    --data-dir "${DATA_DIR}" \
    --node-bin "${NODE_BIN}" \
    --cli-script "${INSTALL_DIR}/dist/cli.js" \
    --user "${SERVICE_USER}" \
    --group "${SERVICE_GROUP}" \
    --env-file "${ENV_FILE}" > "${INIT_PATH}"
  chmod 0755 "${INIT_PATH}"
  rc-update add "${SERVICE_NAME}" default
  rc-service "${SERVICE_NAME}" restart
else
  INIT_PATH="/etc/init.d/${SERVICE_NAME}"
  cp "${SCRIPT_DIR}/sysvinit/numberone-bridge" "${INIT_PATH}"
  chmod 0755 "${INIT_PATH}"
  if command -v update-rc.d >/dev/null 2>&1; then
    update-rc.d "${SERVICE_NAME}" defaults
  elif command -v chkconfig >/dev/null 2>&1; then
    chkconfig --add "${SERVICE_NAME}"
  fi
  "${INIT_PATH}" restart
fi

# Readiness & fresh-process verification probe against port 8080 (or configured BRIDGE_PORT)
for _ in $(seq 1 15); do
  PROBE_INFO="$("${NODE_BIN}" -e "
    const url = process.argv[1];
    const oldPid = process.argv[2];
    fetch(url).then(async (r) => {
      if (!r.ok) process.exit(1);
      const d = await r.json();
      if (!d || d.status !== 'ready') process.exit(1);
      if (!d.capabilities || d.capabilities.repoMove !== true) process.exit(1);
      if (oldPid && String(d.pid || '') === oldPid) process.exit(1);
      process.stdout.write([d.version || '', d.pid || '', d.startedAt || ''].join('|'));
      process.exit(0);
    }).catch(() => process.exit(1));
  " "${HEALTH_URL}" "${OLD_PID}" 2>/dev/null || true)"
  if [[ -n "${PROBE_INFO}" ]]; then
    IFS='|' read -r READY_VER READY_PID READY_AT <<< "${PROBE_INFO}"
    echo "[n1-bridge] Service '${SERVICE_NAME}' is READY (v${READY_VER}, pid ${READY_PID}, started ${READY_AT})."
    echo "[n1-bridge] Default bridge-main-viewer: http://127.0.0.1:${BRIDGE_PORT}/"
    echo "[n1-bridge] Linux CLI viewer:           bridge-main-viewer --url http://127.0.0.1:${BRIDGE_PORT}"
    exit 0
  fi
  sleep 1
done

echo "[n1-bridge] Warning: service installed, but ${HEALTH_URL} did not verify a freshly restarted backend within 15s." >&2
exit 1
