# Writing a Community Adapter for Federis AI

Federis AI separates core governance orchestration from external runtimes through clean domain ports in [`apps/api/src/domain/ports.ts`](../apps/api/src/domain/ports.ts). Keeping new inference, retrieval, guardrail, and policy integrations inside Community Edition (`Apache-2.0`) paths lets your contribution merge with **DCO sign-off only (`git commit -s`)** and no CLA.

---

## 1. Extension Points & Reference Implementations

All domain ports are framework-free TypeScript interfaces in [`apps/api/src/domain/ports.ts`](../apps/api/src/domain/ports.ts). Concrete adapters live under [`apps/api/src/infrastructure/`](../apps/api/src/infrastructure):

| Capability | Domain Port / Interface | Reference Implementations | Key Config Env Vars |
| --- | --- | --- | --- |
| **Inference Runtime** | `InferenceProvider` (`generate`, optional `generateStream`) | `ResilientInferenceProvider` in [`inference-provider.ts`](../apps/api/src/infrastructure/inference-provider.ts); [`apps/inference-gateway/src/`](../apps/inference-gateway/src) | `FEDERIS_INFERENCE_FABRIC_MODE`, `FEDERIS_EXTERNAL_LLM_MODE`, `FEDERIS_BEDROCK_MODE` |
| **Retrieval & Vector Stores** | `RetrievalProvider` + `EmbeddingAdapter` (`search`, `upsertDocuments`, `listDocuments`, `describe`, optional `deleteBySourceId`, `listDocumentsByParent`, `updateDocumentTenantIds`) | `OpenSearchRetrievalProvider`, `SolrRetrievalProvider`, `QdrantVectorRetrievalProvider`, `MilvusVectorRetrievalProvider`, `HybridRetrievalProvider`, `IcebergRetrievalProvider` in [`retrieval-providers.ts`](../apps/api/src/infrastructure/retrieval-providers.ts) | `FEDERIS_RETRIEVAL_PROVIDER_MODE`, `FEDERIS_EMBEDDING_PROVIDER_MODE` |
| **Guardrails & PII Detection** | `GuardrailsEngine` / `ExternalGuardrailProvider` (`inspectInput`, `reviewOutput`) | `HttpExternalGuardrailProvider` and `PresidioHttpGuardrailProvider` in [`guardrails-engine.ts`](../apps/api/src/infrastructure/guardrails-engine.ts) | `FEDERIS_GUARDRAILS_PROVIDER_MODE`, `FEDERIS_GUARDRAILS_PROVIDERS`, `FEDERIS_GUARDRAILS_FAIL_CLOSED`, `FEDERIS_PRESIDIO_ANALYZER_URL` |
| **Policy Evaluation & Rego Packs** | `PolicyEngine` (`evaluate`) | `RuleBasedPolicyEngine`, `OpaPolicyEngine` in [`policy-engine.ts`](../apps/api/src/infrastructure/policy-engine.ts); [`federis-control-plane.rego`](../config/opa/policies/federis-control-plane.rego) | `FEDERIS_POLICY_ENGINE_MODE`, `FEDERIS_OPA_URL`, `FEDERIS_OPA_TIMEOUT_MS`, `FEDERIS_OPA_FAIL_CLOSED` |

---

## 2. Engineering & Security Rules for Adapters

Every Community adapter must obey four invariants before review:

1. **Stay Apache-2.0**
   - Put adapters under `apps/api/src/infrastructure/` and depend only on permissively licensed packages (`pnpm license:check` enforces this).
2. **Fail closed on security boundaries**
   - **Tenant isolation:** Retrieval adapters must never default an omitted `tenantId` to a shared tenant (`requireTenantId` in `retrieval-providers.ts` throws rather than risking cross-tenant reads).
   - **Policy & external guardrails:** When `FEDERIS_OPA_FAIL_CLOSED=true` or `FEDERIS_GUARDRAILS_FAIL_CLOSED=true`, unreachable upstream services or malformed responses must deny/refuse cleanly instead of failing open.
   - **Sovereign profile URL validation:** Register new external URLs with sovereign validation in [`config.ts`](../apps/api/src/infrastructure/config.ts) when the runtime enforces private-network egress constraints.
3. **Explicit timeouts and injectable `fetcher` (`typeof fetch`)**
   - Wrap every outbound HTTP call in an `AbortController` timeout (`withTimeout(timeoutMs, ...)` pattern in [`retrieval-providers.ts`](../apps/api/src/infrastructure/retrieval-providers.ts#L83-L95)) and validate payloads with Zod schemas from `@federis/contracts`.
   - Accept an injectable `fetcher: typeof fetch` in constructor options so unit tests run offline and deterministically without network sockets.
4. **Secret-safe logging & error handling**
   - Read credentials via explicit inline/mounted file config (`*_API_KEY`, `*_API_KEY_FILE`, `*_API_KEY_SOURCE`) and never log authorization headers, raw API keys, or unmasked PII.

---

## 3. Step-by-Step Wiring Checklist

### Step 1: Validate environment config (`apps/api/src/infrastructure/config.ts`)
Add your adapter's mode enum value (for example under `FEDERIS_RETRIEVAL_PROVIDER_MODE` or `FEDERIS_GUARDRAILS_PROVIDER_MODE`), endpoint URL (`optionalNonEmptyUrlString`), bounded timeout (`z.coerce.number().int().positive().default(...)`), and fail-closed/API-key options in [`config.ts`](../apps/api/src/infrastructure/config.ts). Document new defaults in `.env.example`.

### Step 2: Implement the domain port (`apps/api/src/infrastructure/<adapter>.ts`)
Implement the exact interface from [`apps/api/src/domain/ports.ts`](../apps/api/src/domain/ports.ts). Keep framework/Fastify request objects out of the adapter; operate strictly on typed domain inputs and return Zod-validated domain outputs.

For **retrieval providers**:
- Enforce `requireTenantId(input.tenantId)` on `search` and `listDocumentsByParent`.
- Filter by `allowedRegions`, `maxClassification`, `blockedSourceTypes`, and `dataDomainId`.
- Implement `deleteBySourceId` when the backend supports source cleanup so connector deletions do not leave orphaned chunks.

For **guardrail providers**:
- Honor `failClosed` consistently on timeouts, non-2xx responses, and unparseable responses.
- Tokenize sensitive detections through the platform `TokenVault` rather than leaving raw secrets in reasons or interventions.

For **inference providers**:
- Implement `generate(input)` and, when supported by the upstream transport, `generateStream(input)` yielding `InferenceStreamChunk`.
- Surface upstream status errors cleanly so `ResilientInferenceProvider` circuit breaking and retries handle transient `5xx` vs non-retryable `4xx` responses accurately.

### Step 3: Wire the adapter in `platform.ts`
Register the factory branch inside [`apps/api/src/infrastructure/platform.ts`](../apps/api/src/infrastructure/platform.ts) using the shared `integrationFetcher` (so mTLS/egress posture applies uniformly) and pass explicit config timeouts.

### Step 4: Write deterministic unit tests
Add unit tests under [`apps/api/test/`](../apps/api/test) using an injected mock `fetcher` covering:
- Happy-path request/response mapping
- Timeout abort handling (`AbortController`)
- Non-2xx / invalid JSON fail-closed behavior
- Tenant/classification/region filter enforcement (for retrieval or policy adapters)

Reference tests in the repository:
- Inference: [`apps/api/test/inference-provider.test.ts`](../apps/api/test/inference-provider.test.ts)
- Guardrails (Presidio HTTP & timeouts): [`apps/api/test/presidio-http-provider.test.ts`](../apps/api/test/presidio-http-provider.test.ts), [`apps/api/test/guardrails-engine.test.ts`](../apps/api/test/guardrails-engine.test.ts)
- Retrieval: [`apps/api/test/retrieval-engine.test.ts`](../apps/api/test/retrieval-engine.test.ts)
- Policy & OPA: [`apps/api/test/policy-engine.test.ts`](../apps/api/test/policy-engine.test.ts)

### Step 5: Verify gates and commit with DCO `-s`

```bash
pnpm check           # eslint + typecheck + vitest + full build
pnpm license:check   # zero copyleft production dependency check
git commit -s -m "feat(adapter): add <backend> provider"
```
