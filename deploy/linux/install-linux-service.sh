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
BRIDGE_GOOGLE_CLIENT_ID="${BRIDGE_GOOGLE_CLIENT_ID:-}"
BRIDGE_GOOGLE_CLIENT_SECRET="${BRIDGE_GOOGLE_CLIENT_SECRET:-}"
BRIDGE_GOOGLE_REDIRECT_URI="${BRIDGE_GOOGLE_REDIRECT_URI:-}"
BRIDGE_ADMIN_EMAILS="${BRIDGE_ADMIN_EMAILS:-onimurasame@gmail.com}"
BRIDGE_GOOGLE_ALLOWED_EMAILS="${BRIDGE_GOOGLE_ALLOWED_EMAILS:-}"
BRIDGE_GOOGLE_ALLOWED_DOMAINS="${BRIDGE_GOOGLE_ALLOWED_DOMAINS:-}"
BRIDGE_GOOGLE_ALLOW_ANY_EMAIL="${BRIDGE_GOOGLE_ALLOW_ANY_EMAIL:-false}"
BRIDGE_OAUTH_SESSION_SECRET="${BRIDGE_OAUTH_SESSION_SECRET:-}"
ENABLE_DEMO="${ENABLE_DEMO:-false}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Error: run install-linux-service.sh as root (e.g. sudo ./deploy/linux/install-linux-service.sh)." >&2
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

ENV_FILE="${CONF_DIR}/bridge.env"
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
BRIDGE_GOOGLE_CLIENT_ID=${BRIDGE_GOOGLE_CLIENT_ID}
BRIDGE_GOOGLE_CLIENT_SECRET=${BRIDGE_GOOGLE_CLIENT_SECRET}
BRIDGE_GOOGLE_REDIRECT_URI=${BRIDGE_GOOGLE_REDIRECT_URI}
BRIDGE_ADMIN_EMAILS=${BRIDGE_ADMIN_EMAILS}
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
