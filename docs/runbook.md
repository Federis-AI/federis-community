# Federis AI Runbook

## Start

For Docker Compose and running from source, see the [installation guide](installation-guide.md). Day-2 operations are in the [operations guide](devops-guide.md).

## Health checks

- `/health`
- `/health/live`
- `/health/ready`
- `/api/metrics`

## Standard verification

```bash
pnpm check
```

## Common operator checks

- confirm `bootstrapLoaded`, `providersConfigured`, and `retrievalFabricIndexed` are `true`
- confirm `auditDurable` and `auditAnchored` match the intended deployment profile
- confirm `/api/control-center` shows the intended `deployment.profile`
- confirm `/health/live` on the inference gateway shows the expected `role`, `queueMode`, and `runtimeMode`
- confirm `/v1/catalog` on the inference gateway contains only the intended approved models
- confirm `/v1/models` on the API lists only approved Federis models when called with a `model:invoke` key or valid bearer token
- confirm `/v1/chat/completions` returns `x-federis-trace-id` and `x-federis-request-id` when called with `query:run` and valid user context
- inspect `/api/metrics` for rising `requests_total`, `responses_answered_total`, and circuit state
- inspect `/metrics` on the inference gateway for request, admission, queue, and worker counters
- filter `/api/audit` by `requestId` after reproducing any issue
- review `/api/admin/overview` for model governance, ingestion queue and SLO posture
- confirm query rate limit settings from environment if 429 responses spike
- run `POST /api/admin/audit/archive/run` after generating anchors to verify site-approved transit signing and S3-compatible object-lock archival in production profiles

## Audit key rotation and WORM verification

Use this procedure when rotating audit signing material or proving WORM archive custody in a sovereign production site:

1. Open a change request that records the current signing provider, target signing provider, key name, archive bucket, retention mode, retention days, and rollback contact.
2. Confirm the replacement key is generated in the site-approved HSM/KMS or Vault Transit boundary and delivered by the approved secret-sync path. Do not put key material in `.env` files committed to source control.
3. Update the mounted signing secret or transit key reference, then restart the API.
4. Run a low-risk governed query and confirm `/api/audit` contains the new request chain.
5. Run `POST /api/admin/audit/archive/run` with a platform admin token.
6. Run `POST /api/admin/audit/archive/verify` and confirm `verified=true`, zero missing anchors, zero invalid cursor entries, and zero remote retention failures.
7. Record the returned archive cursor, chain-head metadata, object-lock retention mode, retain-until date, ETag evidence, and HSM/KMS key version in the change request.
8. Keep the previous key available for verification until every retained audit anchor signed by that key ages out under the site's retention policy.

Fail closed if the archive verify call reports retention, cursor, signature, or chain-head mismatch. Treat that as an audit integrity incident and preserve the affected cursor file and remote object metadata for investigation.

## Ingestion corpus quality gate

Use this procedure before marking a production corpus or connector `Verified`:

1. Register each source through `POST /api/admin/document-sources` with owner, region, classification, source type, tags, and source-trust notes.
2. If the source provides a pinned checksum, include a `sha256:<digest>` note on the source registration.
3. Enable `FEDERIS_INGESTION_CONTENT_PROVIDER_MODE=http` for site connector, OCR, DLP, or parser services. Keep those services separate from Federis AI core and expose them through the configured content-provider endpoint.
4. Queue a `DOCUMENT_CORPUS` job through `POST /api/admin/ingestion/jobs`, then run `POST /api/admin/ingestion/jobs/run-next`.
5. Confirm the job indexes only expected chunks, records a `content-sha256:<digest>` note, and skips unchanged content on a second run unless `force-reindex` is present in job notes.
6. Review the retrieval provider for region, classification, tenant, workspace, and data-domain metadata on every indexed chunk.
7. Confirm failed connector responses, checksum mismatches, or invalid bodies are recorded on the failed ingestion job in the control-plane registry.
8. Attach sample source registrations, connector response hashes, indexed chunk IDs, retrieval metadata screenshots, and DLQ replay decisions to the corpus approval record.

Do not mark a source `Verified` from Federis AI configuration alone. Verification requires live connector output, checksum evidence, retrieval metadata inspection, and owner approval.

## OpenAI-compatible API smoke checks

Set the API URL and a Federis-issued key that has `query:run model:invoke`:

```bash
export FEDERIS_API_BASE_URL=http://localhost:4000
export FEDERIS_API_KEY=federis_platform_or_developer_key
```

List approved models:

```bash
curl -sS "$FEDERIS_API_BASE_URL/v1/models" \
  -H "Authorization: Bearer $FEDERIS_API_KEY"
```

Run a non-streaming governed chat completion:

```bash
curl -sS "$FEDERIS_API_BASE_URL/v1/chat/completions" \
  -H "Authorization: Bearer $FEDERIS_API_KEY" \
  -H "Content-Type: application/json" \
  -H "x-federis-target-region: IN" \
  -H "x-federis-classification: CONFIDENTIAL" \
  -d '{
    "model": "federis-secure-mini",
    "user": "admin-fc28dc13",
    "messages": [
      {
        "role": "user",
        "content": "Summarize UPI fraud controls without exposing customer account numbers."
      }
    ]
  }'
```

Expected result:

- HTTP `200`
- response object is `chat.completion`
- response headers include `x-federis-trace-id` and `x-federis-request-id`
- `/api/audit?requestId=<id>` includes the normal governed request events and `api_key_authenticated` for API-key calls

Common failures:

- `401 authentication_required`: no valid Keycloak bearer token or Federis API key
- `401 api_key_authentication_failed`: supplied Federis API key is invalid or inactive
- `403 api_key_authentication_failed`: key missing `query:run` or `model:invoke`
- `429 rate_limit_exceeded`: IP rate limit or API-key quota was exceeded
- `403 subject_mismatch`: Keycloak subject differs from request `user`
- `400 user_context_required`: API-key caller omitted `user` and `x-federis-user-id`
- `400 invalid_header`: Federis region or classification override header is malformed

## Key environment variables

Control-plane API (`apps/api`):

- `FEDERIS_API_HOST`
- `FEDERIS_API_PORT`
- `FEDERIS_RATE_LIMIT_WINDOW_MS`
- `FEDERIS_RATE_LIMIT_MAX`
- `FEDERIS_MANAGEMENT_RATE_LIMIT_MAX` (default 600 per window and per IP, shared across management routes and applied separately per route to non-query paths outside `/api/*`)
- `FEDERIS_ALLOWED_ORIGINS`
- `FEDERIS_ENABLE_DEMO_FAILURES`
- `FEDERIS_REQUIRE_SECURE_BOOTSTRAP`
- `FEDERIS_DEPLOYMENT_PROFILE`
- `FEDERIS_AUDIT_VAULT_MODE`
- `FEDERIS_AUDIT_VAULT_DIR`
- `FEDERIS_AUDIT_VAULT_ANCHOR_INTERVAL`
- `FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE`
- `FEDERIS_AUDIT_EXTERNAL_ARCHIVE_MODE`
- `FEDERIS_AUDIT_EXTERNAL_SIGNING_MODE`
- `FEDERIS_VAULT_TRANSIT_URL`
- `FEDERIS_VAULT_TRANSIT_KEY_NAME`
- `FEDERIS_AUDIT_ARCHIVE_S3_ENDPOINT`
- `FEDERIS_AUDIT_ARCHIVE_S3_BUCKET`
- `FEDERIS_WORKLOAD_IDENTITY_DOC_PATH`
- `FEDERIS_SERVICE_MTLS_CERT_FILE`
- `FEDERIS_SERVICE_MTLS_KEY_FILE`
- `FEDERIS_SERVICE_MTLS_CA_FILE`
- `FEDERIS_INFERENCE_FABRIC_MODE`
- `FEDERIS_INFERENCE_GATEWAY_URL`
- `FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS`
- `FEDERIS_INFERENCE_GATEWAY_PROBE_RATE_LIMIT_MAX` (default 120 per minute per IP and probe, counted separately on each gateway replica)

For Kubernetes API access, use the certificate authority from the service account, kubeconfig, or GPU site configuration. The client requires certificate verification. For connector checks and Ollama or external provider registration, configure the final HTTP endpoint directly because those requests reject redirects.
- `FEDERIS_INFERENCE_GATEWAY_CATALOG_RELOAD_URL`
- `FEDERIS_MODEL_GOVERNANCE_MODE`
- `FEDERIS_MLFLOW_URL`
- `FEDERIS_MLFLOW_TIMEOUT_MS`
- `FEDERIS_OBSERVABILITY_CORRELATION_MODE`
- `FEDERIS_OBSERVABILITY_TRACE_UI_URL`
- `FEDERIS_OBSERVABILITY_LOG_SEARCH_URL`
- `FEDERIS_OBSERVABILITY_LOG_SEARCH_INDEX`
- `FEDERIS_OBSERVABILITY_METRICS_UI_URL`
- `VITE_FEDERIS_API_BASE_URL` (admin and chat consoles)

Inference gateway (`apps/inference-gateway`):

- `FEDERIS_INFERENCE_GATEWAY_ROLE`
- `FEDERIS_INFERENCE_QUEUE_MODE`
- `FEDERIS_INFERENCE_QUEUE_REDIS_URL`
- `FEDERIS_INFERENCE_QUEUE_NAME`
- `FEDERIS_INFERENCE_QUEUE_RESULT_TTL_SEC`
- `FEDERIS_INFERENCE_QUEUE_WAIT_TIMEOUT_MS`
- `FEDERIS_INFERENCE_QUEUE_POLL_INTERVAL_MS`
- `FEDERIS_INFERENCE_WORKER_CONCURRENCY`
- `FEDERIS_MODEL_CATALOG_PATH`

## Observability correlation check

Use the audit API to verify that a request can be traced through logs and telemetry:

```bash
curl "$FEDERIS_API_BASE_URL/api/audit?traceId=$TRACE_ID" \
  -H "Authorization: Bearer $AUDITOR_TOKEN"
```

Expected result:

- `correlation.mode` is `configured` in production profiles.
- `correlation.links` includes a Jaeger trace link when trace UI is configured.
- `correlation.links` includes an OpenSearch query link when log search is configured.
- `correlation.links` includes a metrics query link when metrics UI is configured.

If links are absent, validate the `FEDERIS_OBSERVABILITY_*` variables and confirm your trace and log services are reachable.

## Incident Response Workflow

1. **Identify:** Capture `x-federis-request-id` and `x-federis-trace-id`, note whether the symptom is policy denial, guardrail refusal, provider failover, or rate limiting, and query `GET /api/audit?requestId=<id>`.
2. **Contain:** Lower `FEDERIS_RATE_LIMIT_MAX` on abuse spikes, or stop routing traffic to the API when `/health/ready` fails.
3. **Investigate:** Inspect policy/sovereignty trace records, guardrail decisions, and `/api/metrics` (`inference_failures_total`, `rate_limit_rejections_total`, circuit state).
4. **Recover & Verify:** Restart after fixing configuration drift, confirm `/health/ready`, and verify both allowed and fail-closed denial paths before closing the incident.
