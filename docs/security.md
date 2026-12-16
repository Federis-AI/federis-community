# Federis AI Security Notes

## Security posture

Federis AI is built fail-closed by default. Policy, sovereignty, and guardrail controls execute before or around retrieval and inference, and every meaningful decision is recorded in the audit vault with a trace ID.

## Threat model summary

### Primary threat categories

- unauthorized access to restricted region or classification data
- cross-boundary retrieval leakage
- prompt injection and policy bypass attempts
- unsupported or hallucinated output presented as grounded fact
- operator misuse or excessive request volume
- insufficient auditability after an incident

### High-value assets

- classified synthetic document corpus
- policy decision traces
- audit history
- inference routing and provider state
- operator actions and request context

### Trust boundaries

- browser to API
- control-plane orchestration to inference adapters
- request pipeline to audit and metrics stores
- region and source-pool boundaries enforced by sovereignty rules

## Current controls

- schema validation on input and output contracts
- explicit RBAC and ABAC policy evaluation
- sovereignty enforcement before retrieval
- blocked partner feeds in sovereign lanes
- PII masking and prompt-injection rejection
- claim grounding and explainability
- append-only style audit sequencing
- tamper-evident audit hash chaining
- durable filesystem audit retention with manifest anchors for sovereign profiles
- HMAC-signed anchor manifests for stronger audit seal verification
- append-only mirrored anchor manifests with startup verification against the primary chain head
- external audit archive adapters for Vault-compatible transit signing and S3-compatible object-lock retention
- mounted-file delivery for audit signing and mTLS bundles
- SPIFFE-style workload identity document loading with trust-domain validation
- SPIRE Workload API socket posture reporting for production service identity readiness
- mounted certificate posture reporting with issuer, validity window, age, expiry, SPIFFE URI match status, and rotation state
- strict outbound mTLS transport for HTTPS control-plane integrations when a certificate bundle is present
- identity-bound Istio AuthorizationPolicy manifests for API, OPA, Keycloak, Postgres, Redis, inference gateway, and vLLM service lanes
- trace correlation and metrics
- rate limiting on query execution
- startup validation for document and provider availability
- deployment-profile validation for private-network sovereign endpoints, workload identity, and service trust posture
- scoped API-key and Keycloak bearer-token enforcement on OpenAI-compatible `/v1/models` and `/v1/chat/completions` routes

## Production hardening checklist

When deploying Federis AI outside `local-demo`:

- Configure Vault Transit or HSM-backed signing and S3 Object Lock archival with site-managed credentials
- Mount SPIRE / workload SVID certificates and validate trust domains at startup
- Scope API keys to the minimum required capabilities (`model:invoke`, `query:run`) and enforce tenant isolation
- Validate approved model digests and run corpus/guardrail verification before promoting models to production

## OpenAI-compatible API security notes

The `/v1/*` compatibility surface is not a raw model proxy. It accepts OpenAI-shaped requests, then executes the normal Federis control-plane pipeline.

Auth requirements:

- local demo mode may run unauthenticated only when local auth bypass is explicitly enabled
- production-style profiles require Keycloak bearer auth or a Federis API key
- Federis API keys must carry `model:invoke` for `/v1/models` and `query:run` for `/v1/chat/completions`
- API-key callers must supply Federis user context with `user` or `x-federis-user-id`
- Keycloak callers may not submit for a different `user` than the authenticated subject

The compatibility layer returns OpenAI-shaped error envelopes for authentication, authorization, invalid request, rate limit, and unsupported streaming cases so client integrations can fail closed without scraping Federis-specific response text.

## Next production steps

- SPIRE Workload API SVID fetch adapter and registration workflow automation
- live Istio allowed/denied mTLS smoke tests for each service lane
- live Secrets Store CSI provider integration with site-approved KMS or HSM
- live OPA deployment and policy bundle parity testing
- vLLM or other local secure inference runtime
- hosted or in-cluster OpenTelemetry, Jaeger, Prometheus, Perses, and OpenSearch deployment profiles
- secret rotation and deployment-specific hardening controls
