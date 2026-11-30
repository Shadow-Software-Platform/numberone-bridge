#!/usr/bin/env bash
set -euo pipefail

# Deploy or update Number One Bridge (& bridge-main-viewer :8080) on an existing AWS ECS cluster.
# Requires: aws CLI v2, jq

ECS_CLUSTER="${ECS_CLUSTER:?Set ECS_CLUSTER to your target ECS cluster name}"
ECS_SERVICE="${ECS_SERVICE:-numberone-bridge}"
TASK_DEF_FILE="${TASK_DEF_FILE:-deploy/aws-ecs/task-definition.fargate.json}"
IMAGE_URI="${IMAGE_URI:-}"
AWS_REGION="${AWS_REGION:-us-east-1}"

if ! command -v aws >/dev/null 2>&1; then
  echo "Error: aws CLI v2 is required." >&2
  exit 1
fi

TMP_DEF="$(mktemp)"
trap 'rm -f "${TMP_DEF}"' EXIT

if [[ -n "${IMAGE_URI}" ]]; then
  jq --arg img "${IMAGE_URI}" '.containerDefinitions[0].image = $img' "${TASK_DEF_FILE}" > "${TMP_DEF}"
else
  cp "${TASK_DEF_FILE}" "${TMP_DEF}"
fi

echo "[n1-bridge ecs] Registering task definition from ${TASK_DEF_FILE}..."
TASK_DEF_ARN="$(aws ecs register-task-definition \
  --region "${AWS_REGION}" \
  --cli-input-json "file://${TMP_DEF}" \
  --query 'taskDefinition.taskDefinitionArn' \
  --output text)"

echo "[n1-bridge ecs] Registered: ${TASK_DEF_ARN}"
echo "[n1-bridge ecs] Updating service ${ECS_SERVICE} in cluster ${ECS_CLUSTER}..."

aws ecs update-service \
  --region "${AWS_REGION}" \
  --cluster "${ECS_CLUSTER}" \
  --service "${ECS_SERVICE}" \
  --task-definition "${TASK_DEF_ARN}" \
  --force-new-deployment >/dev/null

echo "[n1-bridge ecs] Waiting for ECS service stabilization..."
aws ecs wait services-stable \
  --region "${AWS_REGION}" \
  --cluster "${ECS_CLUSTER}" \
  --services "${ECS_SERVICE}"

echo "[n1-bridge ecs] Deployment complete. bridge-main-viewer default view is live on container port 8080."
