# Federis AI API Reference

Federis AI exposes control-plane orchestration, governance, audit, API key management, and OpenAI-compatible inference routes on port `4000` by default.

All `/v1/*` compatibility routes pass through the same policy, sovereignty, guardrail, hallucination-shield, and tamper-evident audit pipeline as native `/api/query` requests—they do not act as an unauthenticated model proxy.

Examples use the demo user `admin-fc28dc13` from the default `banking` dataset; in `local-demo` with auth disabled, the `Authorization` header can be left out.

---

## Core Control-Plane Endpoints

| Area | Endpoint | Purpose |
|---|---|---|
| Health | `GET /health`, `GET /health/live`, `GET /health/ready` | Process liveness and integration readiness |
| Bootstrap & Overview | `GET /api/bootstrap`, `GET /api/control-center` | System snapshot, security posture, deployment profile |
| Governed Query | `POST /api/query` | Full pipeline execution (policy, sovereignty, RAG, inference, guardrails, audit) |
| Audit & Verification | `GET /api/audit`, `GET /api/audit/export`, `POST /api/admin/audit/archive/run`, `POST /api/admin/audit/archive/verify` | Filtered hash-chained audit ledger and WORM archive verification |
| Metrics | `GET /api/metrics` | Request, refusal, policy, and circuit-breaker metrics |
| Ingestion | `POST /api/admin/document-sources`, `POST /api/admin/ingestion/jobs`, `POST /api/admin/ingestion/jobs/run-next` | Corpus registration and ingestion execution |
| Model Governance | `POST /api/admin/model-releases`, `PATCH /api/admin/model-releases/:releaseId`, `GET /api/admin/runtime/vllm/models` | Release plans, approvals, and vLLM catalog discovery |
| Readiness & Ops | `GET /api/admin/readiness-gaps`, `POST /api/admin/readiness-remediations`, `POST /api/admin/devops/checks` | Operational readiness tracking and DevOps validation evidence |
| Developer Portal | `GET /api/developer/portal` | App onboarding, scopes, model instances, SDK snippets |

---

## OpenAI-Compatible Endpoints (`/v1/*`)

### Field Mapping

| OpenAI-compatible field | Federis control-plane mapping |
|---|---|
| `model` | `requestedModel` (validated against approved catalog) |
| `messages` | Normalized governed prompt with role context |
| `input` | Embedding adapter input |
| `user` | Subject/operator identifier when using API-key auth |
| `x-federis-target-region` | `targetRegion` override |
| `x-federis-classification` | `requestedClassification` override |
| `x-federis-routing-mode` | `PINNED` (default) or `AUTO` |
| `x-federis-release-mode` | `INTERNAL` (default), `CUSTOMER_FACING`, or `REGULATED_ACTION` |
| `x-federis-approval-id` | Required for customer-facing and regulated release modes |

### `GET /v1/models`

Requires `model:invoke` scope (API key) or valid Keycloak JWT. Returns the approved catalog models the caller may use and a configured runtime can serve:

```bash
curl -sS http://localhost:4000/v1/models \
  -H "Authorization: Bearer $FEDERIS_API_KEY"
```

### `POST /v1/chat/completions`

Requires `query:run` scope (API key) or valid Keycloak JWT:

```bash
curl -sS http://localhost:4000/v1/chat/completions \
  -H "Authorization: Bearer $FEDERIS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "federis-secure-mini",
    "user": "admin-fc28dc13",
    "messages": [
      { "role": "user", "content": "Summarize UPI fraud controls without exposing customer account numbers." }
    ]
  }'
```

### `POST /v1/embeddings`

Requires `embedding:create` scope (API key) or valid Keycloak JWT. Routes through deterministic local embeddings in `local-demo` or an external HTTP embedding adapter when `FEDERIS_EMBEDDING_PROVIDER_MODE=http`:

```bash
curl -sS http://localhost:4000/v1/embeddings \
  -H "Authorization: Bearer $FEDERIS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "federis-embedding-local",
    "user": "admin-fc28dc13",
    "input": ["sovereign control plane", "audit trail"]
  }'
```

Response headers always include `x-federis-trace-id` and `x-federis-request-id` for trace correlation in `/api/audit`, which lists only the caller's own tenant's events. In the local demo with sign-in disabled, name the demo user the request ran as:

```bash
curl -H "x-federis-user-id: admin-fc28dc13" \
  "http://localhost:4000/api/audit?requestId=<x-federis-request-id>"
```

---

## API Key Management (`/api/auth/api-keys`)

Authenticated routes requiring PostgreSQL persistence (`FEDERIS_CONTROL_PLANE_STORE_MODE=postgres`), valid tenant context, and administrative or developer RBAC roles:

- `POST /api/auth/api-keys` — Create a key (`key_name`, `tier`: `STANDARD | PREMIUM | ENTERPRISE`, `scopes`, optional `expires_in_days` / `rotation_interval_days`). Raw key material is displayed only once at creation.
- `GET /api/auth/api-keys` — List keys scoped to the authenticated user and tenant.
- `GET /api/auth/api-keys/:key_id` — Inspect metadata and usage for a key owned by the authenticated user and tenant.
- `POST /api/auth/api-keys/:key_id/rotate` — Issue a replacement key and revoke the previous credential.
- `DELETE /api/auth/api-keys/:key_id` — Revoke an active key with audit reason.
- `GET /api/auth/api-keys/stats` — Retrieve tenant-scoped key usage metrics.

### Key entitlements, personal keys and alerts

Platform keys (`/api/admin/api-keys`) and personal keys are stored in `federis_platform_api_keys`, which holds only a salted hash of each key. A key can be limited to some models (`allowedModels`), some workspaces (`allowedWorkspaceIds`) and an expiry date (`expiresAt`). An admin sets these on create, or with `PATCH /api/admin/api-keys/:keyId` and `action: "update_entitlements"`. Every request made with a key is checked against them:

- A model outside `allowedModels` is refused with `403` (`API_KEY_MODEL_NOT_ENTITLED`), whether the caller names it or the router picks it.
- A key with `allowedWorkspaceIds` must name one of those workspaces on each request, in `workspaceId` or the `x-federis-workspace-id` header. Otherwise the request gets `403` (`API_KEY_WORKSPACE_REQUIRED` or `API_KEY_WORKSPACE_NOT_ENTITLED`).
- A used-up monthly quota returns `429`, and an expired or revoked key returns `401`.
- If the check cannot complete, for example because the key store is unreachable, the request gets `503` and does not go through.

Personal keys (signed-in session only; an API key cannot manage keys):

- `GET /api/my-api-keys` — The caller's own keys. Nobody else's keys are listed.
- `POST /api/my-api-keys` — Issue a key (`label`, `scopes` from `query:run`, `model:invoke` and `embedding:create`, `monthly_limit`, optional `allowed_models`, `allowed_workspace_ids` and `expires_at`, at most 365 days ahead, which is also the default). It acts only as its owner, and can be limited only to workspaces the owner belongs to. The raw key is returned once.
- `DELETE /api/my-api-keys/:keyId` — Revoke one of the caller's keys. Someone else's key returns `404`.
- `GET /api/my-api-keys/alerts` — Expiry and disuse alerts on the caller's keys.

A scheduled scan runs every `FEDERIS_API_KEY_SCAN_INTERVAL_MS` (default one hour; `0` turns it off). It records an alert when a key expires within `FEDERIS_API_KEY_EXPIRY_WARNING_DAYS` (default 14), or has not been used for `FEDERIS_API_KEY_UNUSED_DAYS` (default 90). Each condition alerts only once. Admins see their tenant's alerts at `GET /api/admin/api-keys/alerts` and can run the scan now with `POST /api/admin/api-keys/alerts/scan`.

### Authentication & Error Envelopes

Supported credential headers on `/v1/*`:

- `Authorization: Bearer <Keycloak JWT>`
- `Authorization: Bearer federis_*` / `Authorization: ApiKey federis_*` / `x-federis-api-key: federis_*`

| HTTP | Code | Meaning |
|---|---|---|
| `400` | `invalid_request` / `invalid_header` | Malformed request body or override headers |
| `400` | `user_context_required` / `unknown_user` | Missing or unrecognized operator identifier |
| `401` | `authentication_required` / `api_key_authentication_failed` | Missing, expired, or invalid credential |
| `403` | `subject_mismatch` / `api_key_authentication_failed` | Token subject mismatch or insufficient API key scope |
| `429` | `rate_limit_exceeded` | Request or token quota exceeded |
| `503` | `DATABASE_UNAVAILABLE` | PostgreSQL pool unavailable for persistence-backed endpoints |

## Knowledge embedding models

With OpenSearch, Postgres and `FEDERIS_MODEL_REGISTRY_ENABLED=true`, knowledge ingestion and search use the tenant's Model Registry embedding role. Saving `embeddingModelId` at `PUT /api/admin/model-registry/role-assignment` probes the deployed endpoint and stores its vector size. An unavailable model or dimension mismatch returns 400 without changing the assignment.

Without a selected model, ingestion fails with instructions to select one. Search uses keywords and returns `retrieval.degraded.reasons`. Each model and vector size has its own index; reads, re-embedding and cleanup are tenant filtered.

Platform admins and DevOps can use the Knowledge embeddings panel on the Knowledge Base page, or these tenant-scoped endpoints:

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/admin/knowledge/embedding` | Active, selected and target model, dimensions, status, counts and error |
| POST | `/api/admin/knowledge/embedding/confirm` | Verify matching document/chunk counts and atomically activate the ready target |
| POST | `/api/admin/knowledge/embedding/retry` | Rebuild a failed or ready target |
| POST | `/api/admin/knowledge/embedding/cancel` | Abandon the target and restore the active model's role assignment |

A switch re-embeds the active index in the background. Search keeps using the active model until confirmation, including an empty knowledge base's first selection. Index writes wait during rebuilding and confirmation, then use the current state. Failures retain the old model; successful confirmation deletes the old tenant vectors. Unready switches and count mismatches return 409. Interrupted jobs resume when the tenant's state is next read. Other retrieval modes and deployments without Model Registry retain their existing configuration.

### Tenant semantic cache

When Model Registry is enabled, the semantic response cache resolves the tenant's active knowledge embedding model for each lookup and write. An absent or unavailable model skips caching; no local fallback vectors are stored. Model identity and vector size are checked along with tenant, data domain and role. Selecting, confirming or cancelling an embedding change clears that tenant's entries; other tenants retain theirs. Embedding adapters are resolved afresh, and invalidation generations prevent in-flight embeddings from restoring cleared entries.

`FEDERIS_SEMANTIC_CACHE_MAX_ENTRIES_PER_BUCKET` now caps the entire tenant list across domains and models. Individual entries retain their configured TTL even when later writes refresh the list's expiry. Redis keys use a new `v2` namespace, so old static-model vectors are never reused and expire under their original TTL. Deployments without Model Registry retain their configured static embedding provider.
