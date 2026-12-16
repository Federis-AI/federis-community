# Federis AI Architecture Diagrams

Three views of the platform. In the platform view, dashed parts are Enterprise Edition modules, which are commercially licensed and not included in this repository. For the written architecture, see [architecture.md](architecture.md).

## Platform view

Clients, the control-plane pipeline, the external services it calls through adapters, and (dashed) the Enterprise modules that are not included.

![Federis AI architecture](federis-architecture.svg)

## Governed request flow

What happens to one request, in order. Any step can stop the request; a stop is recorded in the audit ledger like an answer.

```mermaid
sequenceDiagram
  autonumber
  actor User as User or application
  participant API as Federis API
  participant IAM as Keycloak / API key
  participant Guard as Guardrails
  participant Gov as Model governance
  participant Policy as Policy and sovereignty
  participant Retrieval as Retrieval
  participant Runtime as Inference runtime
  participant Audit as Audit ledger

  User->>API: Chat or /v1/chat/completions
  API->>IAM: Verify the caller
  IAM-->>API: User, roles, tenant
  API->>API: Route to a model (pinned or auto)
  API->>Guard: Input guardrail (mask PII, refuse injection)
  API->>Gov: Is the model ACTIVE and served by a configured runtime?
  Gov-->>API: Eligible, or denied
  API->>Policy: RBAC, ABAC, classification, region
  Policy-->>API: ALLOW, ALLOW_WITH_CONSTRAINTS or DENY
  API->>Retrieval: Search only the allowed sources (within budget)
  Retrieval-->>API: Evidence with citations
  API->>Runtime: Generate (vLLM, Triton, external or mock)
  Runtime-->>API: Draft answer
  API->>Guard: Output guardrail and grounding check
  API->>Audit: Append the hash-chained decision trail
  API-->>User: Answer, refusal or denial, with request and trace ids
```

## Local topology

How the Community Edition runs on one machine with `docker compose up` or `pnpm dev`. Federis owns the API and consoles; everything else is a separate service, and the dashed ones are optional.

```mermaid
flowchart LR
  subgraph Federis["Federis AI (this repository)"]
    API["Control-plane API :4000"]
    Admin["Admin console :5174"]
    Chat["Chat workspace :5175"]
    Gateway["Inference gateway"]
  end

  Postgres["PostgreSQL"]
  Keycloak["Keycloak"]
  OPA["OPA"]
  Search["OpenSearch / Qdrant / Milvus"]
  Models["vLLM / Ollama / OpenAI-compatible endpoint"]
  OTel["OTLP collector"]

  Admin --> API
  Chat --> API
  API --> Postgres
  API --> Keycloak
  API --> OPA
  API --> Search
  API --> Gateway
  Gateway --> Models
  API --> OTel

  style Keycloak stroke-dasharray: 6 4
  style OPA stroke-dasharray: 6 4
  style Search stroke-dasharray: 6 4
  style OTel stroke-dasharray: 6 4
```

## Boundary rules

- Federis AI owns governance, policy orchestration, sovereignty enforcement, audit semantics, explainability and operator workflows.
- Keycloak, OPA, OpenSearch, Qdrant, Milvus, MLflow, vLLM, Ollama, Triton, Prometheus and Jaeger stay external, reached through adapters.
- Integration points stay adapter-based, API-driven and replaceable.
- Production deployments fail closed for auth, policy, service trust, audit durability and private-network boundaries.
