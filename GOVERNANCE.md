# Governance of Federis AI

**Federis AI** is an open-core sovereign AI control plane created and commercially backed by **AI Arsenal Private Limited** (India). This repository, the Community Edition, is licensed under the **Apache License, Version 2.0** (`Apache-2.0`). The Enterprise Edition is a separate, commercially licensed product that is not part of this repository.

---

## 1. Guiding Principles

- **Open-Core Clarity:** Everything required to run an OpenAI-compatible, policy-governed, audited AI control plane remains permanently `Apache-2.0` in the Community Edition. Enterprise Edition code is not added to this repository; its console pages appear only as locked placeholders.
- **Vendor & Infrastructure Neutrality:** Core domain ports keep inference runtimes, policy engines, identity providers, vector stores, and telemetry backends pluggable without vendor lock-in.
- **Sovereign-First Engineering:** Security defaults fail closed, audit trails are tamper-evident, and production dependencies remain strictly GPL/AGPL/SSPL-free (`pnpm license:check`).
- **Meritocratic Maintainership:** Technical influence in Community Edition is earned through consistent code quality, architectural stewardship, and helpful community reviews—regardless of employer.

---

## 2. Contributor Ladder

### Contributors
Anyone who opens issues, participates in RFC discussions, improves docs/policies, or submits signed-off (`git commit -s`) pull requests.

### Subsystem Reviewers
Active contributors demonstrating deep ownership in a specific subsystem (e.g., OPA policy packs, retrieval adapters, inference gateway, local setup) invited by Maintainers to review and triage PRs in that area.

### Maintainers
Trusted technical leaders promoted by consensus of existing Maintainers and the Technical Steering Committee (TSC). Maintainers hold merge rights on Community Edition paths, participate in release readiness, and help mentor new contributors.

### Technical Steering Committee (TSC)
Responsible for core architecture, domain port stability, security response, release cadence, and long-term roadmap alignment. The initial TSC is appointed by **AI Arsenal Private Limited** and expands via meritocratic nomination as independent community maintainers emerge.

---

## 3. Decision-Making & RFCs

- Significant changes to `packages/contracts`, core request orchestration, security posture, or adapter interfaces begin as an **Architecture RFC** in GitHub Discussions.
- Maintainers target a **24–48 hour** initial response on new issues and PRs.
- Commercial licensing, Enterprise Edition priorities, and brand stewardship ([TRADEMARKS.md](TRADEMARKS.md)) are administered by **AI Arsenal Private Limited**.
