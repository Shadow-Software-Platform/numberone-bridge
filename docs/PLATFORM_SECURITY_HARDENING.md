# Shadow Software Platform — Organization-Wide Hardening Blueprint (All Number One Components)

This guide defines the **platform-level GitHub, CI/CD, supply-chain, container/IaC, and Number One (`n1`) governance architecture** across every repository in the **`Shadow-Software-Platform`** organization (`numberone`, `numberone-bridge`, future `vector-ux`, connectors, desktop/service viewers, and infrastructure modules).

---

## 1. Baseline vs. Next-Level Hardening Matrix

| Control Layer | `numberone` Baseline | `numberone-bridge` (Implemented Now) | Platform-Wide Target (`Shadow-Software-Platform` Org) |
| --- | --- | --- | --- |
| **Workflow Integrity Gate** | 40-char SHA pins, minimal `permissions:`, `pull_request_target` guard, CodeQL lockstep | + `persist-credentials: false`, job `timeout-minutes:`, `run:` script-injection guard, spoofable `github.actor` check, `Dockerfile` `@sha256:` pinning, cross-workflow lockstep | Centralized in `Shadow-Software-Platform/.github` reusable workflows + org-level Actions SHA-pinning policy |
| **Static Workflow Analysis** | Regex verifier (`verify-workflows.mjs`) | + **CodeQL `actions`** language + **`zizmor`** (`zizmor.yml` explicit publisher allowlist) | Required check across all org repos via Org Ruleset |
| **Runner Runtime Security** | Standard hosted runner | + **`step-security/harden-runner`** egress & file-integrity telemetry on every job | Enforce allowlisted `egress-policy: block` on all publish/release jobs |
| **Supply-Chain Cooldown** | Weekly Dependabot (`npm`, `github-actions`) | + **`docker` ecosystem** + **Dependabot `cooldown:`** (7d default/patch/minor, 14d major) | Enforced across all repos via org-level Dependabot & Dependency Review rules |
| **Container & IaC Security** | Hardened `Dockerfile` + `--read-only` smoke test | + live `/api/v1/health` read-only smoke test + **Trivy CVE scan** (`HIGH,CRITICAL`) | + Trivy IaC/config + Checkov on `deploy/` & `infra/`, GHCR **Cosign** keyless signing & image attestations |
| **Release Provenance & SBOM** | npm OIDC Trusted Publishing (`--provenance`) + `SHA256SUMS.txt` | + **CycloneDX SBOM (`sbom.cdx.json`)** + **GitHub Artifact Attestations** (`actions/attest-build-provenance`) | Require OIDC-only publishing on npm org (zero classic tokens) + verify via `gh attestation verify` |
| **GitHub Repo Governance** | Default-branch ruleset, Dependabot alerts/fixes, core secret scanning | + **Non-provider secret patterns**, **validity checks**, **read-only `GITHUB_TOKEN`**, **`npm` env branch/tag lock**, **Immutable `v*.*.*` Tag Ruleset** | Promote to **Org-Level Security Configurations** + **Org-Level Rulesets** applying automatically to `*` repos |
| **Scorecard Posture** | Manual | + **OpenSSF Scorecard** (`scorecard.yml`) publishing SARIF & public score | Track org-wide Scorecard >= 8.5/10 across all public components |
| **Number One (`n1`) Hooks** | Local `n1 attach .` | + Portable repo-tracked **`.githooks/`** (`pre-push` runs `verify-workflows.mjs` + `n1`) & portable harness shims (`AGENTS.md`, `CLAUDE.md`, Cursor, Copilot) | Org-wide `.githooks/` template + Bridge telemetry federation (`n1-bridge connect`) across all component workspaces |

---

## 2. Create the Organization Control Plane (`Shadow-Software-Platform/.github`)

Currently `Shadow-Software-Platform/.github` does not exist. Creating it unlocks **zero-duplication security enforcement** across all current and future Number One repositories:

```text
Shadow-Software-Platform/.github/
├── profile/README.md                      # Public organization landing page & trust center
├── SECURITY.md                            # Default vulnerability disclosure policy for all repos
├── CODE_OF_CONDUCT.md                     # Org-wide Code of Conduct
├── SUPPORT.md                             # Org-wide support & diagnostic guide
├── workflow-templates/                    # One-click hardened starter workflows for new repos
└── .github/
    └── workflows/
        ├── reusable-node-ci.yml           # Shared lint/typecheck/test/audit/tarball/Trivy pipeline
        ├── reusable-codeql.yml            # Shared CodeQL (javascript-typescript + actions + IaC)
        ├── reusable-workflow-security.yml # Shared zizmor + verify-workflows supply-chain gate
        ├── reusable-dependency-review.yml # Shared license & moderate+ CVE PR gate
        ├── reusable-dependabot-triage.yml # Shared signed-commit & tag-provenance triage
        ├── reusable-npm-oidc-release.yml  # Shared OIDC publish + CycloneDX SBOM + SLSA attestations
        └── reusable-scorecard.yml         # Shared OpenSSF Scorecard SARIF publisher
```

Each component repo (`numberone`, `numberone-bridge`, `vector-ux`, etc.) then calls these reusable workflows pinned by 40-char commit SHA — so upgrading a scanner, adding a new banned license, or tightening `harden-runner` allowlists propagates cleanly across the entire platform.

---

## 3. Organization-Level GitHub Settings (Org Owner Action Plan)

Because org-wide settings require an organization owner session in GitHub (`https://github.com/organizations/Shadow-Software-Platform/settings/`), apply these once at the org level so **every new repository starts hardened before its first commit**:

1. **Identity & Member Access** (`/settings/security`):
   - Enable **Require two-factor authentication for everyone in the organization**.
   - Set **Base repository permissions** (`/settings/member_privileges`) to **Read** (or **No permission** for least privilege).
   - Restrict repository deletion and repository visibility changes to **Organization owners only**.
2. **Code Security Configurations** (`/settings/security_products` → *Global settings & Configurations*):
   - Apply the **GitHub Recommended** (or custom hardened) configuration automatically to **all existing and newly created repositories**:
     - Dependency graph + Dependabot alerts + Dependabot security updates: **Enforced**
     - Secret scanning + Push protection + Non-provider patterns + Validity checks: **Enforced**
     - Private Vulnerability Reporting: **Enabled**
3. **GitHub Actions Org Policy** (`/settings/actions`):
   - **Actions permissions**: Select *Allow enterprise/organization and select non-organization actions* → allow actions created by GitHub + verified creators + explicit allowlist (`step-security/harden-runner`, `aquasecurity/trivy-action`, `ossf/scorecard-action`, `zizmorcore/zizmor-action`, `dependabot/fetch-metadata`).
   - **Require actions to be pinned to a full-length commit SHA**: **Enabled** (GitHub enforces SHA pinning at the runner engine level!).
   - **Workflow permissions**: Default `GITHUB_TOKEN` = **Read repository contents and packages permissions**; **Uncheck** *"Allow GitHub Actions to create and approve pull requests"*.
   - **Fork pull request workflows**: Require approval for **all outside collaborators** (not just first-time contributors).
4. **Org-Wide Repository Rulesets** (`/settings/rules`):
   - **Org Default-Branch Protection** (targeting all repos `*`, ref `~DEFAULT_BRANCH`):
     - Block branch deletion & force pushes (`non_fast_forward`)
     - Require linear history
     - Require pull requests with stale-review dismissal, CODEOWNER review, and conversation resolution
     - *(When all maintainers have SSH/GPG commit signing enabled)*: Enable **`required_signatures`** (also supported per-repo via `./scripts/configure-github.sh --require-signed-commits`).
   - **Org Immutable Release Tags** (targeting all repos `*`, ref `refs/tags/v*.*.*`):
     - Block tag deletion, tag updates, and non-fast-forward changes — protecting npm SLSA provenance across every package in `@shadow-software-platform/*`.
5. **Immutable Releases & Artifact Attestations**:
   - Enable **Immutable Releases** on GitHub repositories once releases are cut, ensuring uploaded tarballs, SBOMs, and checksums cannot be silently swapped post-publish.

---

## 4. npm Organization & Container Registry Hardening

1. **`@shadow-software-platform` npm Organization**:
   - Enforce **2FA required for all members** and **Require two-factor authentication or granular/OIDC automation** on every package.
   - Configure **Trusted Publishers (OIDC)** per package (`@shadow-software-platform/numberone`, `@shadow-software-platform/numberone-bridge`, etc.) bound strictly to:
     - Organization: `Shadow-Software-Platform`
     - Repository: `<repo>`
     - Workflow filename: `release.yml`
     - Environment: `npm`
   - Once initial bootstrap publish succeeds, **revoke/remove `NPM_TOKEN` secrets** so publishing is 100% keyless OIDC with mandatory SLSA provenance.
2. **Container & Multi-Cloud IaC Hardening (Ready for `feat/sse-driven-realtime-ui` & Future Services)**:
   - Publish signed container images to `ghcr.io/shadow-software-platform/<component>` with `actions/attest-build-provenance` + SBOM attestations (`actions/attest-sbom`).
   - Add **IaC Misconfiguration Scanning** (Trivy `scan-type: config` + Checkov) whenever `deploy/` or `infra/` (Kubernetes, Helm, Terraform/OpenTofu, AWS ECS/CloudFormation/CDK, Bicep, Pulumi, Ansible, Packer, Nomad) is merged into `master`.
   - Enforce Kubernetes `restricted` Pod Security Standard (`runAsNonRoot: true`, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`) and default-deny `NetworkPolicy` egress across Helm/Kustomize manifests.
   - For desktop/service binaries (e.g., `bridge-main-viewer` on Windows/Linux), emit detached SHA-256 checksums + GitHub Artifact Attestations for every platform binary on release.

---

## 5. Cross-Repo Number One (`n1`) Governance & Live Federation

1. **Standardized `.githooks/` Across Every Component**:
   - Every repository ships portable `.githooks/{post-commit,post-checkout,post-merge,pre-push}` + `scripts/install-n1-hooks.sh` (`npm run hooks:install`).
   - `pre-push` acts as a fast local fail-closed gate running `scripts/verify-workflows.mjs` before commits ever reach GitHub.
2. **Portable AI Harness Directives**:
   - Commit machine-independent `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/numberone.mdc`, and `.github/copilot-instructions.md` (keeping machine-specific `.mcp.json` and `.numberone/projections/` in `.gitignore`) so every AI agent honors `L1 > L2 > L3 > L4` invariants.
3. **Dogfooding Federation into `numberone-bridge`**:
   - Connect every `Shadow-Software-Platform` component workspace to a single internal `numberone-bridge` tenant (`shadow-software-platform`) grouped by platform domain (`core-runtime`, `control-plane`, `ui-vectorux`, `infra-ops`) so SecurityOfficer findings, CI crashes, and lessons learned aggregate in real time across the entire organization.
