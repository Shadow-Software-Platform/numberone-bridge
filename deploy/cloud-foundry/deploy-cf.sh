#!/usr/bin/env bash
set -euo pipefail

# Deploy Number One Bridge (& bridge-main-viewer) onto an existing Cloud Foundry foundation.
# Supports both buildpack (`MODE=buildpack`) and OCI Docker (`MODE=docker`) pushes,
# optional NFS/SMB volume binding, and zero-downtime rolling strategy.

MODE="${MODE:-buildpack}"
VARS_FILE="${VARS_FILE:-deploy/cloud-foundry/vars.example.yml}"
STRATEGY="${STRATEGY:-rolling}"
VOLUME_SERVICE="${VOLUME_SERVICE:-}"
VOLUME_MOUNT_PATH="${VOLUME_MOUNT_PATH:-/data}"
APP_NAME="${APP_NAME:-numberone-bridge}"

if ! command -v cf >/dev/null 2>&1; then
  echo "Error: Cloud Foundry CLI (cf v8+) is required." >&2
  exit 1
fi

if [[ "${MODE}" == "buildpack" ]]; then
  echo "[n1-bridge cf] Building TypeScript dist before buildpack push..."
  npm run build
  MANIFEST="deploy/cloud-foundry/manifest.yml"
else
  MANIFEST="deploy/cloud-foundry/manifest-docker.yml"
fi

echo "[n1-bridge cf] Pushing ${APP_NAME} using ${MANIFEST} (strategy=${STRATEGY})..."
cf push -f "${MANIFEST}" --vars-file "${VARS_FILE}" --strategy "${STRATEGY}"

if [[ -n "${VOLUME_SERVICE}" ]]; then
  echo "[n1-bridge cf] Binding persistent volume service '${VOLUME_SERVICE}' at ${VOLUME_MOUNT_PATH}..."
  cf bind-service "${APP_NAME}" "${VOLUME_SERVICE}" -c "{\"mount\":\"${VOLUME_MOUNT_PATH}\"}" || true
  cf set-env "${APP_NAME}" BRIDGE_DATA_DIR "${VOLUME_MOUNT_PATH}/numberone-bridge"
  cf restart "${APP_NAME}" --strategy "${STRATEGY}"
fi

ROUTE_URL="$(cf app "${APP_NAME}" | awk '/routes:/ {print $2; exit}')"
if [[ -n "${ROUTE_URL}" ]]; then
  echo "[n1-bridge cf] Verifying readiness at https://${ROUTE_URL}/api/v1/health/ready ..."
  curl -fsS "https://${ROUTE_URL}/api/v1/health/ready" || true
  echo ""
  echo "[n1-bridge cf] bridge-main-viewer live at https://${ROUTE_URL}/"
fi
