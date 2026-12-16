# Federis AI Developer Guide

This guide is for engineers building features, fixing bugs, extending integrations, or validating local changes in Federis AI.

## Audience

Use this guide if you are working on:

- API behavior
- policy, guardrails, or sovereignty logic
- frontend console changes
- inference gateway behavior
- deployment assets or contracts

## 1. Repository layout

Main work areas:

- [apps/api](../apps/api): Fastify control-plane API
- [apps/inference-gateway](../apps/inference-gateway): internal inference fabric gateway
- [apps/admin](../apps/admin): administrative governance & operations console
- [apps/chat](../apps/chat): governed end-user workspace
- [packages/contracts](../packages/contracts): shared Zod contracts and DTOs
- [packages/test-data](../packages/test-data): synthetic records and test fixtures
- [packages/provider-sdk](../packages/provider-sdk), [packages/realtime-client](../packages/realtime-client): adapter SDK and streaming client
- [apps/multimodal-gateway](../apps/multimodal-gateway): separately deployed gateway for files, speech, search and images
- [config](../config): Keycloak realm and OPA policies
- [scripts](../scripts): Compose migration step, local vLLM scripts and the licence check

Enterprise Edition code is not part of this repository; its console pages appear as locked placeholders. See [Enterprise Edition (not included)](../README.md#enterprise-edition-not-included).

## 2. Local setup

Follow [Run from source](installation-guide.md#3-run-from-source) in the installation guide. It covers `.env`, PostgreSQL and `pnpm dev`.

Useful local endpoints once it runs:

- admin console: `http://localhost:5174`
- chat workspace: `http://localhost:5175`
- API: `http://localhost:4000`, with `/api/bootstrap`, `/api/developer/portal`, `/v1/models`, `/v1/chat/completions` and `/v1/embeddings`

## 3. Engineering conventions

Federis AI follows:

- strict TypeScript
- schema-first contracts with Zod
- small focused modules
- clear domain naming
- fail-closed validation for security-sensitive behavior
- append-only audit semantics

Keep changes aligned with:

- [architecture.md](architecture.md)
- [api-reference.md](api-reference.md)
- [security.md](security.md)
- [writing-an-adapter.md](writing-an-adapter.md) (for new inference, retrieval, guardrail, or policy adapters)

## 4. Development workflow

Standard workflow:

1. identify the domain area to change
2. update or add tests first where behavior changes
3. implement the minimum viable code path
4. refactor only after tests pass
5. run the quality gates before committing

Primary commands:

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm check
```

## 5. Where to change common features

### Control-plane request flow

Start with:

- [query-service.ts](../apps/api/src/application/query-service.ts)

This orchestrates:

- policy evaluation
- sovereignty checks
- retrieval
- inference
- guardrails
- explainability
- audit recording

### Policy behavior

Start with:

- [policy-engine.ts](../apps/api/src/infrastructure/policy-engine.ts)
- [federis-control-plane.rego](../config/opa/policies/federis-control-plane.rego)

### Guardrails

Start with:

- [guardrails-engine.ts](../apps/api/src/infrastructure/guardrails-engine.ts)

### Retrieval and grounding

Start with:

- [retrieval-engine.ts](../apps/api/src/infrastructure/retrieval-engine.ts)
- [hallucination-shield.ts](../apps/api/src/infrastructure/hallucination-shield.ts)

### Inference gateway and model admission

Start with:

- [app.ts](../apps/inference-gateway/src/app.ts)
- [model-catalog.ts](../apps/inference-gateway/src/model-catalog.ts)
- [queue.ts](../apps/inference-gateway/src/queue.ts)

### OpenAI-compatible API adapter

Start with:

- [openai-compatible.ts](../apps/api/src/routes/openai-compatible.ts)
- [app.ts](../apps/api/src/app.ts)
- [query-service.ts](../apps/api/src/application/query-service.ts)

Keep the adapter thin. `/v1/models` should read approved models from the admin registry, `/v1/chat/completions` should keep mapping into the existing `QueryService`, and `/v1/embeddings` should use a governed embedding adapter instead of creating a separate inference path.

Compatibility expectations:

- accept Federis-issued API keys through `Authorization: Bearer federis_*` for OpenAI SDK compatibility without treating arbitrary JWT bearer tokens as API keys
- preserve Keycloak subject enforcement when bearer tokens are JWTs
- return OpenAI-shaped errors for `/v1/*`
- return OpenAI-style SSE event payloads when `stream: true` is requested
- expose deterministic embeddings for local development and governed SDK compatibility
- add E2E tests in [openai-compat.e2e.test.ts](../apps/api/test/openai-compat.e2e.test.ts) for auth, scopes, invalid payloads, and error envelopes

### Developer access workflows

Start with:

- [admin.ts](../apps/api/src/routes/admin.ts)
- [admin-registry.ts](../apps/api/src/infrastructure/admin-registry.ts)
- [index.ts](../packages/contracts/src/index.ts)

The developer portal payload is available at `GET /api/developer/portal`. It returns onboarding checklist state, OpenAI-compatible endpoint coverage, SDK snippets, developer keys, model instances, application uploads, provider profiles, and recent developer operation events.

Developer API keys should include only the scopes required by the application, for example:

- `query:run`
- `model:invoke`
- `embedding:create`

New developer-facing workflows should remain metadata/control-plane driven unless they call a separately deployable integration through an adapter.

### Frontend consoles

Start with:

- Admin console: [App.tsx](../apps/admin/src/App.tsx), [api.ts](../apps/admin/src/lib/api.ts), [auth.ts](../apps/admin/src/lib/auth.ts)
- Chat workspace: [App.tsx](../apps/chat/src/App.tsx)

## 6. Testing map

API tests:

- unit and end-to-end tests in [apps/api/test](../apps/api/test) (covering policy, sovereignty, guardrails, observability, auth, route hardening, and audit)

Inference gateway tests:

- [app.test.ts](../apps/inference-gateway/test/app.test.ts)

## 7. Working with data and contracts

Use shared contracts when adding or changing API surfaces:

- [packages/contracts/src/index.ts](../packages/contracts/src/index.ts)

Use synthetic data from:

- [packages/test-data/src/index.ts](../packages/test-data/src/index.ts)

Do not add hidden shape drift between backend and frontend. Contract changes should flow through the shared package.

## 8. Working with deployment assets

If you change runtime behavior that affects deployment:

- update `.env.example`
- update `docker-compose.yml` if a service or setting changes
- update the relevant docs

Examples:

- new secret requirement
- new service endpoint
- new model catalog field
- new queue/runtime mode

## 9. Local debugging

Useful endpoints:

- `/health/live`
- `/health/ready`
- `/api/bootstrap`
- `/api/metrics`
- `/api/control-center`
- inference gateway `/metrics`
- inference gateway `/v1/catalog`

Useful checks:

- verify local profile defaults from `.env.example`
- inspect the control-center posture after config changes
- review [runbook.md](runbook.md) for verification queries

## 10. Before opening a PR or pushing changes

Minimum bar:

```bash
pnpm check
```

Also confirm:

- docs are updated if behavior changed
- no contract drift remains
- synthetic test fixtures and demo datasets still pass validation
