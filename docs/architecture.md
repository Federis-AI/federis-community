# Federis AI Architecture

## Current platform shape

Federis AI is implemented as a modular sovereign control plane with explicit domain ports and adapter boundaries. The local development path remains deterministic for repeatable demos and tests, while production integrations are kept separately deployable and API-based so the platform stays vendor-neutral and legally clean.

The platform is organized around the core principle:

`Control Plane enforces -> Guardrails constrain -> Observability proves`

For a complete visual reference, see [architecture-diagram.md](architecture-diagram.md).

## Monorepo layout

- `apps/api`: Fastify API, orchestration pipeline, observability, and runtime controls
- `apps/inference-gateway`: internal inference gateway, model admission, queueing, and vLLM-compatible provider path
- `apps/admin`: React administrative command center for governance, policy lifecycle, approvals, and operations
- `apps/chat`: React governed end-user workspace
- `apps/multimodal-gateway`: separately deployed gateway for files, speech, web search and images
- `packages/contracts`: shared Zod schemas and domain DTOs
- `packages/test-data`: synthetic users, documents, policies, and providers
- `config`: Keycloak realm and OPA policies for the integrations
- `scripts`: Compose migration step, local vLLM scripts and the licence check
- `docs`: architecture diagrams, installation guides, API reference, security, integration guides, and runbooks

## End-to-end request pipeline

1. The request arrives through the chat API, `/api/query` or the OpenAI-compatible `/v1/*` API.
2. The caller is authenticated (Keycloak JWT or Federis API key) and the request context is built from the authenticated user and tenant.
3. The model router picks a model: the pinned model, or one chosen by `auto` routing.
4. Input guardrails mask sensitive data and reject prompt-injection attempts.
5. Model governance admits only an `ACTIVE` model that a configured runtime can serve.
6. The policy engine evaluates RBAC, ABAC, model, classification and governance constraints, locally or through OPA.
7. The sovereignty engine assigns a routing lane and the allowed data boundaries.
8. The token budget is reserved for the user's department.
9. Retrieval searches only the sources allowed inside that boundary.
10. The inference runtime generates the answer through an adapter or the inference gateway, with retries and circuit breakers.
11. Output guardrails validate, modify or refuse the answer, and the hallucination shield scores its claims against the evidence.
12. The audit vault appends the hash-chained decision trail; metrics and traces are emitted.

Any step can stop the request. A stop is returned as a governed refusal or denial and audited like an answer.

OpenAI-compatible ingress is intentionally thin. `/v1/models` reads from the approved model catalog, and `/v1/chat/completions` maps OpenAI-style messages into the same governed query service used by `/api/query`. The compatibility layer does not own model execution, retrieval, auth, policy, or audit logic; those remain behind Federis ports and provider adapters.

## Architectural boundaries

### Domain

- core concepts and ports
- no HTTP, persistence, or framework logic

### Application

- deterministic request orchestration
- trace and audit event sequencing
- request context construction

### Infrastructure

- durable-or-memory audit vault and metrics registry
- rule-based policy and sovereignty implementations
- retrieval indexing and ranking
- resilient inference provider runtime
- startup config and rate limiting

### Presentation

- REST routes
- operator console
- health, metrics, bootstrap, query, and audit endpoints

## Core Subsystems & Integration Boundaries

### Policy, Authentication & Trust
- Async-safe policy engine port supporting deterministic local evaluation and a fail-closed OPA HTTP runtime adapter (`opa-integration.md`)
- Keycloak-compatible JWT / JWKS verification (`RS256` / `ES256`) with strict issuer, audience, and subject enforcement (`keycloak-integration.md`)
- SPIFFE/SPIRE workload identity validation, mounted mTLS certificate posture, and strict outbound mTLS transport

### Inference & Retrieval Adapters
- Provider abstraction supporting mock, vLLM, Triton (with a Triton serving image you provide), Ray Serve, Amazon Bedrock and external OpenAI-compatible runtimes, with retries, circuit-state tracking and failover
- Approved model catalog admission gating via `apps/inference-gateway` with Redis-backed worker queueing and KEDA scaling
- Metadata-aware retrieval across local keyword, OpenSearch, Solr, Qdrant, Milvus, and hybrid backends with ingestion checksum & DLQ handling

### Observability, Audit & Operations
- OpenTelemetry trace export (`otlp-observability.md`) with defensive PII redaction and non-blocking exporter handling
- Append-only SHA-256 / HMAC hash-chained audit vault with filesystem anchoring, secondary mirroring, Vault Transit signing, and S3 Object-Lock archival
- Opt-in PostgreSQL persistence with row-level tenant isolation, startup validation, rate limiting, and operational dashboards

## Current tradeoffs

- local demo mode still defaults to deterministic providers and file or memory stores where that improves repeatability; production profiles should use Postgres, external policy, external retrieval, external inference, durable audit, and live telemetry backends
- OPA, Keycloak, MLflow, OpenSearch, Qdrant or Milvus, vLLM, OpenTelemetry, SPIRE, Istio, and object-lock archive targets are separately deployable integrations; Federis AI integrates through adapters and manifests rather than embedding their source or becoming their lifecycle owner
- local audit manifest anchors and HMAC signing are suitable for development custody; regulated production should validate external signing, object-lock retention, mirror parity, and restore procedures at the site boundary
- SPIRE and Istio assets exist, and service-trust posture can be reported from mounted certificates, but live Workload API SVID issuance, rotation, and allowed/denied mTLS smoke checks require a real cluster
- GPU scheduling, distributed vLLM, Kueue, Volcano, KubeRay, and live GPU telemetry are represented by manifests and smoke-test hooks, but capacity numbers and failure behavior must be proven on target hardware
- model governance and ingestion workflows are executable control-plane flows, but signing, reviewer separation, production embeddings, corpus validation, and rollback/canary execution still need site-specific integration depth

These tradeoffs are deliberate. Federis AI remains the governance, policy, sovereignty, guardrail, audit, and orchestration control plane while external infrastructure remains replaceable.

## Production reference stack

Federis AI now has an explicit production reference stack for sovereign deployment planning.

### Integrated infrastructure targets

- identity and access:
  - Keycloak
  - SPIRE
  - Secrets Store CSI Driver
- policy:
  - Open Policy Agent
  - optional Styra DAS
- retrieval:
  - OpenSearch
  - Qdrant or Milvus
  - Apache Iceberg
- inference:
  - vLLM
  - Triton
  - Ray Serve
- guardrails:
  - Microsoft Presidio
  - Guardrails AI
  - Rebuff
- observability:
  - OpenTelemetry Collector
  - Jaeger
  - Prometheus
  - Perses
  - OpenSearch
  - Fluentd
- platform security:
  - Istio
  - SPIFFE and SPIRE

### Federis AI-owned custom core

The following should remain custom platform logic even after external integrations are introduced:

- sovereignty-aware routing
- jurisdiction and boundary enforcement
- control-plane decision synthesis across IAM, policy, model, and inference constraints
- constrained governance override flows
- evidence sufficiency and refusal logic
- audit semantics and explainability guarantees for regulated workloads

### Migration posture

The current modular-monolith implementation remains the correct foundation because the domain ports already separate:

- policy evaluation from the application workflow
- retrieval behavior from the query orchestration layer
- inference runtime selection from domain decisioning
- observability and audit outputs from specific telemetry vendors

See [architecture-diagram.md](architecture-diagram.md) for the logical topology, [opa-integration.md](opa-integration.md) for the policy adapter, [otlp-observability.md](otlp-observability.md) for OTLP export, and [keycloak-integration.md](keycloak-integration.md) for IAM verification.
