# Number One Bridge (`n1-bridge`) & `bridge-main-viewer` — Enterprise Deployment Guide

Number One Bridge ships ready for the full spectrum of existing and cloud-native infrastructures—from on-premises Windows Server and Linux fleets to AWS ECS, Cloud Foundry, Kubernetes, Azure Container Apps, Google Cloud Run, DigitalOcean, Oracle Cloud (OCI), and HashiCorp Nomad.

By default, the service listens on **port `8080`** and serves **`bridge-main-viewer`** (the 100% SSE-driven Karen optical HUD + collapsible Tenant Dashboard) at `/`.

---

## 1. Running `bridge-main-viewer` Everywhere

`bridge-main-viewer` operates identically across three surfaces using pure Server-Sent Events (`/api/v1/sse`) with zero REST polling:

| Surface | How to Launch | Notes |
|---|---|---|
| **Service Default View (`:8080`)** | Open `http://<service-host>:8080/` (or `/bridge-main-viewer`) | Served automatically by `n1-bridge serve` when `BRIDGE_SERVE_UI=true` (default). Supports `--base-path /bridge` behind reverse proxies and air-gapped networks (zero external font dependencies). |
| **Linux CLI / Terminal HUD** | `bridge-main-viewer --cli --url http://127.0.0.1:8080` | Real-time ANSI Terminal HUD with upwards green size bars, downwards red latency bars, collapsible Tenant/Group/Owner tree, `FX OFF` default, hotkeys (`t/g/o/d/f/p/v/r/q`), plus `--plain`, `--json`, `--ndjson`, `--once`, `--ascii`, `--no-color`. |
| **Windows App / Web / CLI** | `.\deploy\windows\bridge-main-viewer.ps1 -Url http://127.0.0.1:8080 -Mode app` or `bridge-main-viewer.cmd --cli` | Opens in frameless Edge/Chrome `--app=` desktop window mode, local unbuffered SSE proxy (`--web --token ...`), embedded `:8080` mode (`--embedded`), or interactive Windows Terminal CLI HUD (`--cli`). |

> You can also launch the viewer via the main binary: `n1-bridge viewer [options]`.

---

## 2. Service Runtime & Existing-Infrastructure Controls

### Port, Platform, and Config Precedence
- **Port precedence**: `--port` > `BRIDGE_PORT` > `PORT` (Cloud Foundry, Cloud Run, Azure Container Apps, PaaS) > JSON config file > **`8080`** (default).
- **Host precedence**: `--host` > `BRIDGE_HOST` > JSON config file > `0.0.0.0` (in `--service` / containers / Cloud Foundry / ECS / K8s) or `127.0.0.1` (local interactive).
- **JSON Config File**: Pass `--config /path/to/bridge.config.json` or set `BRIDGE_CONFIG_FILE`.
- **Native TLS / mTLS**: Set `BRIDGE_TLS_CERT` and `BRIDGE_TLS_KEY` (and optional `BRIDGE_TLS_CA` + `BRIDGE_TLS_CLIENT_CERT=true`).
- **Reverse Proxy Prefix**: Set `BRIDGE_TRUST_PROXY=true` and optional `BRIDGE_BASE_PATH=/bridge` (health probes remain reachable at `/api/v1/health/*`).
- **Operational Probes & Metrics**:
  - `GET /api/v1/health` — Full service, journal, SSE, and runtime telemetry.
  - `GET /api/v1/health/live` — Liveness probe (`200` alive, `503` draining).
  - `GET /api/v1/health/ready` — Readiness probe (`200` ready, `503` starting/draining — use for ALB, Cloud Foundry GoRouter, Kubernetes, HAProxy, NGINX, Consul).
  - `GET /api/v1/health/startup` — Startup probe.
  - `GET /api/v1/metrics` — Prometheus / OpenMetrics text exposition (protected by Bearer auth unless `BRIDGE_METRICS_PUBLIC=true`).

### Service Template CLI Generator
Generate environment-specific service descriptors directly from the released CLI:

```bash
n1-bridge service print-systemd --port 8080 --data-dir /var/lib/numberone-bridge
n1-bridge service print-openrc  --port 8080 --data-dir /var/lib/numberone-bridge
n1-bridge service print-winsw   --port 8080 --data-dir "C:\ProgramData\NumberOneBridge\data"
n1-bridge service print-cf      --port 8080 --app-name numberone-bridge
n1-bridge service status        --url http://127.0.0.1:8080
```

---

## 3. Deployment Targets (`deploy/`)

### Windows Service (`deploy/windows/`)
- **Installer**: Run elevated PowerShell:
  ```powershell
  .\deploy\windows\install-windows-service.ps1 -Port 8080 -AdminToken "<secret>"
  ```
  Automatically detects **WinSW**, **NSSM**, or falls back to a boot-triggered Windows Scheduled Task under `NT AUTHORITY\NetworkService`, sets strict NTFS ACLs on `C:\ProgramData\NumberOneBridge`, opens TCP `8080` in Windows Firewall, creates a Start Menu shortcut for `bridge-main-viewer`, and verifies `http://127.0.0.1:8080/api/v1/health/ready`.
- **IIS Reverse Proxy**: Drop [`deploy/windows/iis-web.config`](../deploy/windows/iis-web.config) into your IIS ARR site (disables dynamic compression & response caching so `/api/v1/sse` streams unbuffered).
- **Uninstaller**: `.\deploy\windows\uninstall-windows-service.ps1 [-PurgeData]`.

### Linux Service (`deploy/linux/`)
- **Installer**: Supports **systemd**, **OpenRC** (Alpine/Gentoo), and **SysVinit** (legacy RHEL/Debian):
  ```bash
  sudo BRIDGE_ADMIN_EMAIL=onimurasame@gmail.com BRIDGE_PORT=8080 ./deploy/linux/install-linux-service.sh
  ```
  Creates dedicated unprivileged user `n1bridge`, hardens systemd (`ProtectSystem=strict`, `NoNewPrivileges=yes`, `CapabilityBoundingSet=`), symlinks `n1-bridge` & `bridge-main-viewer` into `/usr/local/bin/`, and verifies `:8080/api/v1/health/ready`.
- **Antigravity Chat Transcript Watcher (`connect-antigravity`)**: Tails `~/.gemini/antigravity/brain` and `~/.gemini/jetski/brain` `transcript.jsonl` files non-blockingly with secret redaction and persistent byte-offset checkpoints into any registered Bridge stream:
  - Linux (`systemd --user`): `./deploy/linux/install-antigravity-watcher.sh` (uninstall via `./deploy/linux/uninstall-antigravity-watcher.sh`).
  - Windows (Logon Scheduled Task): `.\deploy\windows\install-antigravity-watcher.ps1 -BridgeUrl http://<bridge-host>:8080 -RepoId rep_... -Token n1b_...`.
- **Reverse Proxies**: Pre-tuned unbuffered SSE templates for **NGINX** (`nginx.conf`), **Caddy** (`caddy.Caddyfile`), **HAProxy** (`haproxy.cfg`), and **Apache httpd** (`apache-vhost.conf`).
- **Native OS Packages**: Build `.deb`, `.rpm`, or `.apk` packages using [`deploy/linux/packaging/nfpm.yaml`](../deploy/linux/packaging/nfpm.yaml).

### AWS ECS (`deploy/aws-ecs/`)
- **Fargate**: [`task-definition.fargate.json`](../deploy/aws-ecs/task-definition.fargate.json) — `awsvpc`, port `8080`, encrypted EFS persistent journal with Access Point + IAM auth, Secrets Manager `BRIDGE_ADMIN_TOKEN`, read-only rootfs, CloudWatch Logs, readiness healthcheck.
- **EC2 Launch Type**: [`task-definition.ec2.json`](../deploy/aws-ecs/task-definition.ec2.json).
- **Rolling / Circuit Breaker & Blue/Green**: [`service-definition.json`](../deploy/aws-ecs/service-definition.json), [`appspec.yml`](../deploy/aws-ecs/appspec.yml) (AWS CodeDeploy), and [`deploy-ecs.sh`](../deploy/aws-ecs/deploy-ecs.sh).

### Cloud Foundry (`deploy/cloud-foundry/`)
- **Buildpack Push**: [`manifest.yml`](../deploy/cloud-foundry/manifest.yml) (`nodejs_buildpack`, binds `$PORT`, `/api/v1/health/ready`, rolling rollout).
- **OCI Docker Push**: [`manifest-docker.yml`](../deploy/cloud-foundry/manifest-docker.yml).
- **VCAP Volume Auto-Discovery**: Bind any Cloud Foundry NFS/SMB volume service; `n1-bridge` automatically inspects `VCAP_SERVICES` (`volume_mounts[0].container_dir`) for durable journal storage.
- **Deploy Script**: `VARS_FILE=vars.prod.yml ./deploy/cloud-foundry/deploy-cf.sh`.

### Containers, Kubernetes, Helm & Nomad
- **Docker Compose**: [`deploy/docker/docker-compose.yml`](../deploy/docker/docker-compose.yml) (hardened read-only rootfs, `cap_drop: ALL`, port `8080`, optional `--profile proxy` NGINX TLS sidecar).
- **Rootless Podman Quadlet**: [`deploy/docker/podman-quadlet/numberone-bridge.container`](../deploy/docker/podman-quadlet/numberone-bridge.container).
- **Kubernetes Kustomize**: `kubectl apply -k deploy/kubernetes/overlays/prod`.
- **Helm v3**: `helm upgrade --install numberone-bridge ./deploy/helm/numberone-bridge --set bridge.adminToken=<secret>`.
- **HashiCorp Nomad**: `nomad job run deploy/nomad/numberone-bridge.nomad.hcl`.

---

## 4. Infrastructure as Code & Cloud Provider Matrix (`infra/`)

Every IaC template supports installing into **existing corporate networking and clusters** (existing VPCs, Subnets, Resource Groups, ECS Clusters, Cloud Foundry Spaces, or Kubernetes clusters).

| IaC Provider | Supported Cloud / Platform Targets | Path |
|---|---|---|
| **Terraform** (`>= 1.6`) | AWS ECS Fargate, AWS EC2 (Linux & Windows), Azure Container Apps, GCP Cloud Run, Cloud Foundry, DigitalOcean, Oracle Cloud (OCI), Kubernetes (EKS/AKS/GKE/On-Prem) | [`infra/terraform/`](../infra/terraform/) |
| **OpenTofu** (`>= 1.7`) | All Terraform modules + native AES-GCM client-side state & plan encryption | [`infra/opentofu/`](../infra/opentofu/) |
| **Pulumi (TypeScript)** | AWS ECS, Azure Container Apps, GCP Cloud Run, Kubernetes (`cloudProvider` stack config) | [`infra/pulumi/`](../infra/pulumi/) |
| **AWS CloudFormation** | AWS ECS Fargate + EFS + Secrets Manager + SSE-tuned ALB (`3600s` idle timeout) | [`infra/cloudformation/aws-ecs-fargate.yaml`](../infra/cloudformation/aws-ecs-fargate.yaml) |
| **AWS CDK v2 (TypeScript)** | AWS ECS Fargate + EFS + existing VPC lookup (`existingVpcId`) | [`infra/aws-cdk/`](../infra/aws-cdk/) |
| **Azure Bicep** | Azure Container Apps + Azure Files persistent share + optional existing VNet | [`infra/bicep/main.bicep`](../infra/bicep/main.bicep) |
| **Ansible** | Existing Linux (`systemd`) & Windows Server (WinRM) fleets | [`infra/ansible/`](../infra/ansible/) |
| **Crossplane** | Multi-cloud GitOps Kubernetes XRD & Claim (`NumberOneBridge`) | [`infra/crossplane/`](../infra/crossplane/) |
| **HashiCorp Packer** | Immutable Golden VM Images (AWS AMI, GCP Compute Image) preinstalled with service & `bridge-main-viewer` | [`infra/packer/numberone-bridge.pkr.hcl`](../infra/packer/numberone-bridge.pkr.hcl) |

---

## 5. Event-Sourcing Journal Consistency & Rollout Strategy

Because Number One Bridge maintains a strictly linear, cryptographically SHA-256 hash-chained append-only NDJSON journal (`000001.ndjson`, `head.json`):

1. **Single-Writer Per Journal Cell**: Keep `desiredCount = 1` / `replicas = 1` per journal volume (`ReadWriteOnce` PVC, EFS Access Point, Azure File Share, or Cloud Foundry NFS mount) with `maximumPercent = 100, minimumHealthyPercent = 0` (ECS) or `StatefulSet` ordered updates (K8s) so two writers never race on `head.json`.
2. **Graceful SSE Drain**: Set `BRIDGE_SHUTDOWN_DRAIN_MS=2000..3000`. On `SIGTERM`/`SIGINT`/`SIGBREAK`, `/api/v1/health/ready` immediately returns `503`, allowing ALB/GoRouter/Ingress to shift traffic cleanly; connected `bridge-main-viewer` clients automatically resume seamlessly via `Last-Event-ID` once the replacement instance becomes ready.
3. **Horizontal Tenant Sharding**: For multi-region or ultra-high-throughput enterprises, deploy one isolated Bridge service cell per Tenant or Region (each with its own journal volume) and switch between them instantaneously in `bridge-main-viewer` via the Connection modal or `--url`.
4. **Reverse-Proxy SSE Checklist**: Always disable response buffering (`proxy_buffering off` / `flush_interval -1` / `flushpackets=on` / IIS `doDynamicCompression="false"`) and configure idle/read timeouts `>= 3600s` (with `BRIDGE_SSE_HEARTBEAT_MS=15000` keeping proxies alive).
