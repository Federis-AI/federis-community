# Federis AI Public Roadmap

This roadmap tracks upcoming milestones for the **Federis AI Community Edition (`Apache-2.0`)**. Priorities evolve through community feedback in GitHub Discussions and Architecture RFCs.

---

## Q1 2027 — Open-Core Launch & Frictionless Local Adoption (`v0.1` – `v0.2`)
- [x] Apache-2.0 Community Edition repository that runs on one machine (Docker Compose or `pnpm dev`)
- [ ] Pre-built multi-arch container images on GHCR (`api`, `inference-gateway`, `admin`, `chat`)
- [ ] Community **Helm chart** for running the control plane on Kubernetes
- [ ] Native **Ollama** & **SGLang** inference provider adapters (`good first issue`)
- [ ] **pgvector** & **Elasticsearch** retrieval adapters (`good first issue`)
- [x] GitHub Codespaces / Dev Container sandbox (`.devcontainer/`)

## Q2 2027 — Agentic Governance & Regulatory Starter Packs (`v0.3`)
- [ ] **MCP (Model Context Protocol) Governance Gateway** — OPA policy enforcement, tool allowlisting, PII redaction, and audit ledger logging for agentic tool calls
- [ ] **Microsoft Presidio** real-time NER container profile inside `docker-compose`
- [ ] Community **OPA Policy Starter Packs**: EU AI Act, NIST AI RMF, HIPAA, India DPDP Act, and BFSI baseline packs
- [ ] Interactive **Audit Ledger CLI Verifier** (`npx @federis/audit-verify`) for offline tamper inspection

## Q3 2027 — Ecosystem Scale & Foundation Readiness (`v0.4`+)
- [ ] Pluggable guardrail adapter registry (Llama Guard, NeMo Guardrails bridge)
- [ ] OpenTelemetry GenAI semantic conventions full alignment
- [ ] Terraform & Crossplane community provider recipes
- [ ] Evaluation for CNCF / LF AI & Data Sandbox submission for Community Core

---

Want to help shape the roadmap or claim an adapter? Open an **Adapter Proposal** issue or join **GitHub Discussions**!
