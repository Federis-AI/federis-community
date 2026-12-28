<p align="center">
  <img src="docs/assets/federis-ai-banner.svg" alt="Federis AI: Enterprise AI, Sovereign by Design. Putting enterprises back in control of their AI." width="100%" />
</p>

<p align="center">
  One governed gateway between your people, apps and agents and every model you run:<br />
  in your cloud, in your data centre or fully air-gapped.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-00A884?style=flat-square" alt="License: Apache-2.0" /></a>
  <a href="https://github.com/Federis-AI/federis-community/actions/workflows/ci.yml"><img src="https://github.com/Federis-AI/federis-community/actions/workflows/ci.yml/badge.svg" alt="CI Status" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-22%20%7C%2024%2B-339933?style=flat-square" alt="Node.js 22 or 24+" /></a>
  <a href="ROADMAP.md"><img src="https://img.shields.io/badge/Roadmap-Public-00E5C7?style=flat-square" alt="Public Roadmap" /></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-DCO_Welcome-00D1FF?style=flat-square" alt="PRs Welcome" /></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/Federis-AI/federis-community"><img src="https://api.securityscorecards.dev/projects/github.com/Federis-AI/federis-community/badge" alt="OpenSSF Scorecard" /></a>
</p>

<p align="center">
  <a href="#overview">Overview</a> ·
  <a href="#key-capabilities">Capabilities</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#for-research-institutes--academic-labs">Research &amp; Labs</a> ·
  <a href="#enterprise-edition-not-included">Enterprise Edition</a> ·
  <a href="#documentation">Docs</a>
</p>

<p align="center">
  <img src="docs/assets/governed-demo.svg" alt="Federis AI 9-step governed pipeline terminal demo: PII masking, prompt-injection blocking, and SHA-256 audit verification" width="100%" />
</p>

---

## Overview

> Every enterprise wants AI. None can afford to lose control of it: of its data, its models, its spend or its audit trail. **Federis gives you the AI and keeps the control with you.**

**One control plane for every AI request your enterprise makes.** Data leaks, ungoverned models, runaway spend, audits you cannot answer and vendor lock-in are all closed at a single point. Every prompt, from a chat user, an application or an agent, passes the same gates (identity, policy, guardrails, scoped retrieval and token budgets) before a model sees it, and leaves a hash-chained, tamper-evident record behind. 

Your models and data never leave your boundary: run Federis on-premise, in a private cloud or fully air-gapped, with data kept in its permitted region and no telemetry sent home. It speaks the OpenAI API, so existing SDK and LangChain code works unchanged, and `vLLM`, `Triton`, your search engine, identity provider and policy engine plug in through adapters you can swap at any time.

**Built for** banks, insurers, government and other regulated organizations that must prove who used which model, on what data, under which policy.

This repository is the **Community Edition**: Apache-2.0, free to self-host, modify and use commercially. It is a TypeScript monorepo (`Fastify`, `React`, shared `Zod` contracts) that runs on one machine with Docker Compose or from source, developed by **[AI Arsenal Private Limited](https://federis.in/)**. Modules of the commercially licensed Enterprise Edition are not included; they are listed in [Enterprise Edition (not included)](#enterprise-edition-not-included).

---

## Key capabilities

| Area | What Federis provides |
| --- | --- |
| **OpenAI-compatible ingress** | `/v1/models`, `/v1/chat/completions` and `/v1/embeddings`. Existing OpenAI SDK and LangChain code works unchanged, and every call is governed. |
| **Identity and access** | Keycloak OIDC with JWKS verification, scoped developer API keys, multi-tenancy with tenant isolation, RBAC and ABAC. Fails closed. |
| **Policy** | Built-in rule engine or an Open Policy Agent (OPA) adapter that fails closed, a policy simulator, token budgets and rate limits. |
| **Data sovereignty** | Region and classification lanes, blocked sources, egress rules and private-network endpoint validation. |
| **Guardrails** | PII masking before the prompt (built-in or Microsoft Presidio) with a reversible token vault, prompt-injection rejection, output review and claim-level hallucination scoring. |
| **Model governance** | Approved-model catalog, model routing, lifecycle checks and human approval gates before a model may answer. |
| **Retrieval** | Tenant- and clearance-scoped retrieval over OpenSearch, Qdrant, Milvus, Solr or a built-in store, with hybrid search. |
| **Inference** | Internal inference gateway with model admission, queues, circuit-breaker failover and adapters for `vLLM`, `Triton` and `Ray Serve`. |
| **Audit and observability** | Append-only SHA-256 / HMAC hash-chained audit ledger with signed anchors, signed inference receipts, Prometheus metrics and privacy-redacted OTLP traces. |
| **Self-hosting** | Docker Compose or `pnpm dev` from source on one machine. No cloud dependency and no telemetry, so it runs fully offline. |

### How Federis compares

| Capability | LLM proxies (LiteLLM, Portkey) | Chat & app builders (Open WebUI, Dify) | Proprietary Sovereign AI OS / Appliances | **Federis AI (Community)** |
| --- | --- | --- | --- | --- |
| **Open-source & auditable (`Apache-2.0`)** | Yes | Yes | **No (closed-source black box)** | **Yes**, inspectable + Cosign/SBOM/Scorecard |
| **OpenAI-compatible `/v1/*` drop-in** | Yes | Partial | Limited / proprietary SDKs | **Yes**, through the 9-step governance pipeline |
| **Fail-closed OPA policy & sovereignty lanes** | Basic or external | Limited | Built-in (opaque) | **Core design** (OPA + Postgres RLS) |
| **Reversible PII vault & hallucination scoring** | Add-on or partial | Limited | Varies | **Built-in pipeline stages** |
| **Tamper-evident hash-chained audit ledger** | Logs or external DB | App logs | Proprietary | **Built-in SHA-256 / HMAC chain** |
| **Standard K8s / Helm / Slurm / Terraform** | Varies | Varies | Appliance / vendor-managed | **Official Helm, Terraform & Slurm guides** |

> Deep dive: [Why Open, Standards-Based Sovereign AI Beats Proprietary Appliances](docs/why-federis.md) · [System Paper](docs/papers/federis-system-paper.md)

---

## Architecture

Federis is strictly a control plane. External services run separately and are reached through adapter interfaces, each with interchangeable providers.

<p align="center">
  <img src="docs/federis-architecture.svg" alt="Federis AI architecture: clients call the control plane, which runs a nine-step governed pipeline (authenticate, route model, input guardrail, model governance, policy, sovereignty, budget and retrieval, inference, verify and audit) and reaches external services through adapters" width="100%" />
</p>

| Component | Path | Role |
| --- | --- | --- |
| Control-plane API | [`apps/api`](apps/api) | Governance pipeline, admin APIs, audit ledger, OpenAI-compatible ingress |
| Admin Console | [`apps/admin`](apps/admin) | Policies, models, guardrails, sovereignty, tenants, audit and system status |
| Chat Workspace | [`apps/chat`](apps/chat) | Governed end-user chat with citations and file review |
| Inference gateway | [`apps/inference-gateway`](apps/inference-gateway) | Model admission, queues, failover and runtime adapters |
| Multimodal gateway | [`apps/multimodal-gateway`](apps/multimodal-gateway) | Document and media extraction for uploaded files |
| Shared packages | [`packages/`](packages) | Contracts, provider SDK, realtime client, AWS SigV4 and test fixtures |

More detail: [Architecture overview](docs/architecture.md) · [Architecture diagrams](docs/architecture-diagram.md).

---

## Quick start

### Requirements

- **Docker** with Compose v2, for the container quick start
- **Node.js 22, or 24 and later**, and **`pnpm@10.13.1`**, for local development

### 1. Run with Docker Compose

`docker compose up --build` starts the API, the Admin Console, the Chat Workspace and PostgreSQL, and applies the database migrations:

```bash
git clone https://github.com/Federis-AI/federis-community.git
cd federis-community
docker compose up --build
```

| Service | URL |
| --- | --- |
| Chat Workspace | <http://localhost:5175> |
| Admin Console | <http://localhost:5174> |
| Control-plane API | <http://localhost:4000> (`GET /health/live`) |

> [!WARNING]
> The quick start runs with sign-in disabled (`FEDERIS_AUTH_MODE=disabled`) and publishes its ports on all network interfaces. Use it on a trusted machine only. For anything shared, turn on Keycloak sign-in (`FEDERIS_AUTH_MODE=keycloak`, see the [Keycloak guide](docs/keycloak-integration.md)).

Faster start with pre-built images (requires access to `ghcr.io/federis-ai/*`):

```bash
docker compose -f docker-compose.yml -f docker-compose.ghcr.yml up
```

**With local Ollama (1 command, no API keys):** starts a local Ollama container, automatically pulls `llama3.2:3b` (override with `FEDERIS_OLLAMA_MODEL`), and points `api` at `http://ollama:11434`:

```bash
docker compose -f docker-compose.yml -f docker-compose.ollama.yml up --build
```

Then run the 60-second guided governance demo (health, PII masking, prompt-injection probe, and audit ledger verification):

```bash
./scripts/demo/run-governed-demo.sh
```

> The demo defaults to the bundled `federis-secure-mini` model so it passes immediately on a clean stack; register `llama3.2:3b` (`http://ollama:11434`) as `ACTIVE` in the Admin Console and set `FEDERIS_MODEL=llama3.2:3b` to route live completions through Ollama.

**With local vLLM (GPU nodes):** starts a vLLM OpenAI-compatible runtime and wires `inference-gateway` and `api` to it:

```bash
docker compose -f docker-compose.yml -f docker-compose.vllm.yml up --build
```

### 2. Send a governed request

Send an OpenAI-compatible chat completion through the governance pipeline:

```bash
curl -i http://localhost:4000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "federis-secure-mini",
    "user": "admin-fc28dc13",
    "messages": [
      { "role": "user", "content": "Summarize UPI fraud controls without exposing customer account numbers." }
    ]
  }'
```

The `x-federis-trace-id` and `x-federis-request-id` response headers link the request to its entries in the hash-chained audit ledger. To list them, use the `x-federis-request-id` value and the same demo user:

```bash
curl -H "x-federis-user-id: admin-fc28dc13" \
  "http://localhost:4000/api/audit?requestId=<x-federis-request-id>"
```

`events` holds each step of the request, and `verification.verified` reports whether the chain is intact. A caller only ever sees its own tenant's events. With sign-in disabled in the local demo, the `x-federis-user-id` header names the demo user whose tenant to read; with Keycloak sign-in it is ignored, and the tenant comes from the caller's token.

The bundled demo model answers from the demo documents with a grounded summary. A model answers only when it is `ACTIVE` in the governed model ledger; any other request is refused, and the refusal is traced and audited too.

### 3. Run from source

`.env.example` expects PostgreSQL 16 on `localhost:5432` with user, password and database `federis`. Use your own, or start one with Docker:

```bash
docker run -d --name federis-postgres -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=federis -e POSTGRES_PASSWORD=federis -e POSTGRES_DB=federis \
  postgres:16-alpine
```

Then:

```bash
pnpm install
cp .env.example .env    # local-demo profile, sign-in disabled
pnpm db:migrate         # creates the schema; later runs apply only new migrations
pnpm dev                # API :4000, Admin Console :5174, Chat Workspace :5175
```

Run `pnpm db:migrate` before the first start: the API reads some tables while it starts. The [installation guide](docs/installation-guide.md#3-run-from-source) covers troubleshooting.

### Local models

To serve a model on this machine with vLLM (Docker with an NVIDIA GPU, or vLLM-Metal on Apple Silicon), outside the control plane:

```bash
VLLM_MODELS=Qwen/Qwen2.5-0.5B-Instruct pnpm vllm:install
VLLM_MODEL=Qwen/Qwen2.5-0.5B-Instruct pnpm vllm:run    # OpenAI-compatible API on http://localhost:8000/v1
```

Register `http://localhost:8000/v1` as a vLLM engine in the Admin Console. Ollama and any other OpenAI-compatible endpoint work the same way.

### 4. SDK examples and dev containers

- [`examples/`](examples/README.md): runnable OpenAI Python, OpenAI TypeScript and LangChain scripts that send governed requests and verify the audit chain.
- [`.devcontainer/`](.devcontainer/devcontainer.json): open the repository in GitHub Codespaces or a VS Code dev container, preconfigured for Node 22 and `pnpm@10.13.1`.

---

## For Research Institutes & Academic Labs

Federis Community Edition is **Apache-2.0** licensed for academic, non-profit, and commercial research with zero telemetry:

- **Citable artifact:** See [`CITATION.cff`](CITATION.cff) to cite Federis in papers on AI governance, safety, and sovereign inference.
- **Open evaluation datasets:** Use [`datasets/banking-validation/`](datasets/banking-validation/) and [`benchmarks/`](benchmarks/README.md) (`latency-overhead.mjs`, `safety-eval.mjs`, `k6-load-test.js`) for reproducible latency and guardrail catch-rate evaluation.
- **Pluggable Python guardrails:** Drop in custom PyTorch / HuggingFace / LlamaGuard detectors via [`examples/python-guardrail-adapter/`](examples/python-guardrail-adapter/README.md).
- **HPC & Slurm clusters:** Deploy Federis in front of shared Slurm-managed vLLM nodes using [`docs/hpc-slurm-vllm.md`](docs/hpc-slurm-vllm.md).

---

## Configuration

Copy [`.env.example`](.env.example) to `.env`. It documents every setting. The main ones:

| Setting | Values | Default |
| --- | --- | --- |
| `FEDERIS_DEPLOYMENT_PROFILE` | `local-demo`, `on-prem`, `private-cloud`, `air-gapped` | `local-demo` |
| `FEDERIS_AUTH_MODE` | `disabled`, `keycloak` | `disabled` |
| `FEDERIS_POLICY_ENGINE_MODE` | `local`, `opa` | `local` |
| `FEDERIS_RETRIEVAL_PROVIDER_MODE` | `memory`, `opensearch`, `solr`, `milvus`, `hybrid`, `iceberg` | `memory` |
| `FEDERIS_INFERENCE_FABRIC_MODE` | `in_process`, `gateway` | `in_process` |
| `FEDERIS_AUDIT_VAULT_MODE` | `memory`, `filesystem` | `memory` |
| `FEDERIS_POSTGRES_URL` | PostgreSQL connection string | local PostgreSQL |

---

## Enterprise Edition (not included)

Federis AI also has an **Enterprise Edition**, licensed commercially by AI Arsenal Private Limited. Its code is **not in this repository**. It is listed here so you know what exists and where the Community Edition stops.

The Admin Console keeps these pages in its navigation with an **EE** badge. Opening one shows a page that says it is part of the Enterprise Edition. The API does not serve their routes (they return `404`).

| Area | Enterprise modules |
| --- | --- |
| **Agents and training** | **Agent Studio** (governed agent workflows with durable execution), **AI Studio** and its trainer (notebooks, datasets, fine-tuning), **Action Firewall** for agent actions, federated learning |
| **Model risk governance** | **MRMF Governance** (RBI model risk management: inventory, validation, oversight, reports), **Model Factory and approvals**, model provenance, red-team and drift orchestration, evidence packs |
| **Compliance and security** | Compliance Controls, CISO readiness, board report, regulatory evidence, breach register, audit integrity jobs, SIEM integration, anomaly detection, threat intelligence, zero-trust posture, SPIRE identity, privileged access, directory integration (LDAP, SCIM) |
| **Policy** | Policy lifecycle (versioning, approval, rollback), policy reports, policy synthesis, fleet OPA bundle sync |
| **Operations** | **Cloud Fabric** (hardware inventory and reconciliation), GPU provisioning, departments and quotas, analytics, incident center, backup and DR, capacity planning, change management, environments, GitOps and CI/CD, on-call and runbooks, data lineage, ingestion scheduler |
| **Deployment** | Kubernetes and Kyverno manifests, air-gap installers, bare-metal, GPU sites, AWS and Azure deployers, Triton serving image |

For the Enterprise Edition, contact AI Arsenal Private Limited at <https://federis.in/>.

---

## Repository layout

```text
apps/
  api/                    Control-plane API (migrations in apps/api/migrations)
  admin/                  Admin Console
  chat/                   Chat Workspace
  inference-gateway/      Inference gateway
  multimodal-gateway/     Document and media extraction gateway
packages/
  contracts/              Shared Zod contracts and types
  provider-sdk/           Adapter SDK
  realtime-client/        Realtime (WebSocket) client
  aws-sigv4/              AWS SigV4 request signing
  test-data/              Test fixtures
scripts/                  Compose migration step, local vLLM scripts, licence check
docs/                     Architecture, guides and API reference
examples/                 OpenAI SDK and LangChain examples
```

---

## Development and validation

```bash
pnpm check             # ESLint, typecheck, Vitest and full build (also the pre-commit hook)
pnpm license:check     # no GPL, LGPL, AGPL or SSPL production dependency
pnpm audit --prod --audit-level high
```

See the [Developer guide](docs/developer-guide.md) and [Writing an adapter](docs/writing-an-adapter.md).

---

## Security

- **Fail closed.** If authentication, policy or a guardrail cannot reach a decision, the request is denied.
- **Tenant isolation.** Tenant context comes from the authenticated identity, never from the request body, and scopes every query, cache and audit read.
- **Tamper evidence.** Audit records are append-only and hash-chained; signed anchors and inference receipts make changes detectable.
- **Reporting.** Report vulnerabilities privately through GitHub Private Vulnerability Reporting or `security@federis.in`. See [SECURITY.md](SECURITY.md) and the [security notes](docs/security.md).

---

## Documentation

| Topic | Links |
| --- | --- |
| Architecture | [Overview](docs/architecture.md) · [Diagrams](docs/architecture-diagram.md) · [API reference](docs/api-reference.md) |
| Start here | [Documentation index](docs/README.md) |
| Guides | [Installation](docs/installation-guide.md) · [User](docs/user-guide.md) · [Developer](docs/developer-guide.md) · [DevOps](docs/devops-guide.md) · [Runbook](docs/runbook.md) |
| Integrations | [Keycloak](docs/keycloak-integration.md) · [OPA](docs/opa-integration.md) · [OTLP observability](docs/otlp-observability.md) · [Writing an adapter](docs/writing-an-adapter.md) |
| Examples | [OpenAI Python, TypeScript and LangChain](examples/README.md) |

## Community and support

- [Roadmap](ROADMAP.md) · [Contributing (DCO)](CONTRIBUTING.md) · [Governance](GOVERNANCE.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Adopters](ADOPTERS.md)
- Enterprise Edition and commercial support: AI Arsenal Private Limited, <https://federis.in/>

## License

Everything in this repository is licensed under [Apache-2.0](LICENSE); see also [NOTICE](NOTICE). The Enterprise Edition is a separate, commercially licensed product and is not part of this repository. Federis is a trademark of AI Arsenal Private Limited; see [TRADEMARKS.md](TRADEMARKS.md).
