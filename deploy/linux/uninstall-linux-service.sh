#!/usr/bin/env bash
set -euo pipefail

SERVICE_NAME="${SERVICE_NAME:-numberone-bridge}"
INSTALL_DIR="${INSTALL_DIR:-/opt/numberone-bridge}"
DATA_DIR="${DATA_DIR:-/var/lib/numberone-bridge}"
CONF_DIR="${CONF_DIR:-/etc/numberone-bridge}"
PURGE_DATA="${PURGE_DATA:-false}"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Error: run uninstall-linux-service.sh as root." >&2
  exit 1
fi

if command -v systemctl >/dev/null 2>&1 && [[ -f "/etc/systemd/system/${SERVICE_NAME}.service" ]]; then
  systemctl disable --now "${SERVICE_NAME}.service" || true
  rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
  systemctl daemon-reload
elif command -v rc-service >/dev/null 2>&1 && [[ -f "/etc/init.d/${SERVICE_NAME}" ]]; then
  rc-service "${SERVICE_NAME}" stop || true
  rc-update del "${SERVICE_NAME}" default || true
  rm -f "/etc/init.d/${SERVICE_NAME}"
elif [[ -f "/etc/init.d/${SERVICE_NAME}" ]]; then
  "/etc/init.d/${SERVICE_NAME}" stop || true
  rm -f "/etc/init.d/${SERVICE_NAME}"
fi

rm -f /usr/local/bin/n1-bridge /usr/local/bin/numberone-bridge /usr/local/bin/bridge-main-viewer
rm -rf "${INSTALL_DIR}"

if [[ "${PURGE_DATA}" == "true" ]]; then
  rm -rf "${DATA_DIR}" "${CONF_DIR}" /var/log/numberone-bridge
  echo "[n1-bridge] Purged journal data and config directories."
fi

echo "[n1-bridge] Linux service '${SERVICE_NAME}' uninstalled."
