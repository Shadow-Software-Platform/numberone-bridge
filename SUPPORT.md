# Support & Troubleshooting

## Self-Service Diagnostics

Before opening an issue, verify journal cryptographic integrity and projection replay:

```bash
# Verify SHA-256 hash-chained journal segments
node dist/cli.js verify --data-dir ./.bridge-data

# Deterministically rebuild CQRS projections from seq 1
node dist/cli.js replay --data-dir ./.bridge-data

# Verify CI/CD workflow & supply-chain invariants
npm run verify:workflows
```

If using Number One (`@shadow-software-platform/numberone`) in this workspace:

```bash
n1 doctor
n1 verify --local-only
```

## Documentation Resources

- **Overview & Quick Start**: [`README.md`](./README.md)
- **Architecture & RBAC Guide**: [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)
- **REST & SSE API Contract (VectorUX-Ready)**: [`docs/API_AND_SSE_CONTRACT.md`](./docs/API_AND_SSE_CONTRACT.md)
- **Platform Security Hardening Blueprint**: [`docs/PLATFORM_SECURITY_HARDENING.md`](./docs/PLATFORM_SECURITY_HARDENING.md)
- **Security Policy & Threat Model**: [`SECURITY.md`](./SECURITY.md)

## Community & Bug Reports

- **Questions, Deployments & Architecture Discussions**: Use [GitHub Discussions](https://github.com/Shadow-Software-Platform/numberone-bridge/discussions).
- **Deterministic Bugs & Feature Proposals**: Open a structured [GitHub Issue](https://github.com/Shadow-Software-Platform/numberone-bridge/issues/new/choose).
- **Security Vulnerabilities**: Follow [`SECURITY.md`](./SECURITY.md) and use [Private Vulnerability Reporting](https://github.com/Shadow-Software-Platform/numberone-bridge/security/advisories/new).
