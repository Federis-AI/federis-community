# OTLP Observability Integration

Federis AI exports redacted LLM trace telemetry through a generic OTLP HTTP sink. The exporter is disabled by default and can be enabled when a site permits sovereign trace forwarding to an in-cluster or private observability collector.

## Runtime Mode

```bash
FEDERIS_LLM_OBSERVABILITY_MODE=otlp
FEDERIS_LLM_OBSERVABILITY_ENDPOINT=http://otel-collector.observability.svc.cluster.local:4318/v1/traces
FEDERIS_LLM_OBSERVABILITY_TIMEOUT_MS=750
```

Default mode:

```bash
FEDERIS_LLM_OBSERVABILITY_MODE=disabled
```

When OTLP mode is enabled, startup validation requires `FEDERIS_LLM_OBSERVABILITY_ENDPOINT`. In sovereign profiles, the endpoint must stay on a private network. Air-gapped deployments must keep observability export disabled.

## Trace and Log Correlation

Federis AI also exposes investigation links in audit and control-center API responses. This is separate from OTLP export: it does not ship data by itself, it gives operators deterministic links from a request or trace ID into externally deployed tools.

```bash
FEDERIS_OBSERVABILITY_CORRELATION_MODE=enabled
FEDERIS_OBSERVABILITY_TRACE_UI_URL=http://jaeger-query.observability.svc.cluster.local:16686
FEDERIS_OBSERVABILITY_LOG_SEARCH_URL=http://opensearch.logging.svc.cluster.local:9200
FEDERIS_OBSERVABILITY_LOG_SEARCH_INDEX=federis-api-*
FEDERIS_OBSERVABILITY_METRICS_UI_URL=http://prometheus-operated.monitoring.svc.cluster.local:9090
```

The API adds a `correlation` object to:

- `GET /api/audit`
- `GET /api/audit/export`
- `GET /api/control-center`

The links are generated from request IDs and trace IDs and currently target Jaeger-style trace URLs, OpenSearch `_search` queries, and Prometheus-style metrics query URLs.

## What Is Exported

For each completed Federis AI query, the exporter sends:

- OpenTelemetry-compatible trace identifier
- OpenTelemetry-compatible span identifier
- original Federis trace identifier as `federis.trace_id`
- original Federis request identifier as `federis.request_id`
- user identifier
- sanitized prompt
- final answer
- provider and model name
- final status
- policy outcome
- sovereignty lane
- guardrail action
- hallucination shield action
- retrieval evidence score
- degraded-runtime flag

## Privacy and Redaction

Before export, Federis AI redacts:

- account-like numeric identifiers
- email addresses
- phone-like numeric strings

This protects the observability sink from receiving common sensitive values even when upstream guardrails have already masked the prompt.

## Failure Behavior

Telemetry export is not part of the control-plane decision path.

If the OTLP endpoint:

- times out
- returns a non-success status
- is unavailable
- throws an unexpected error

then Federis AI:

- still returns the query response
- increments `llm_observability_export_failures_total`
- does not weaken policy, sovereignty, guardrail, retrieval, inference, or audit enforcement

Successful exports increment `llm_observability_exports_total`.

Log shipping is handled outside the core API. The API writes structured JSON logs with `requestId` and `traceId` fields, so any log shipper (for example Fluent Bit) can forward them to your log store and keep requests correlated.

## Security Notes

- Do not route sovereign telemetry to public collectors.
- Use mounted trust bundles and strict service mTLS when the collector is reached over HTTPS.
- Review retention and export controls before enabling this for classified or regulated workloads.

## Current Implementation Files

- [llm-observability.ts](../apps/api/src/infrastructure/llm-observability.ts)
- [observability-correlation.ts](../apps/api/src/infrastructure/observability-correlation.ts)
- [query-service.ts](../apps/api/src/application/query-service.ts)
- [config.ts](../apps/api/src/infrastructure/config.ts)
- [llm-observability.e2e.test.ts](../apps/api/test/llm-observability.e2e.test.ts)
- [observability.e2e.test.ts](../apps/api/test/observability.e2e.test.ts)
