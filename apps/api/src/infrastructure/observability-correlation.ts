import type {
  AuditEvent,
  AuditEventFilters,
  ObservabilityCorrelation,
  ObservabilityCorrelationLink
} from "@federis/contracts";

import type { ApiConfig } from "./config.js";

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, "");

const unique = (values: Array<string | undefined>): string[] => [
  ...new Set(values.filter((value): value is string => Boolean(value?.trim())))
];

const buildLogQuery = (input: {
  requestIds: string[];
  traceIds: string[];
}): string => {
  const terms = [
    ...input.requestIds.map((requestId) => `requestId:"${requestId}"`),
    ...input.traceIds.map((traceId) => `traceId:"${traceId}"`)
  ];

  return terms.length > 0 ? terms.join(" OR ") : "service:federis-ai-api";
};

export const buildObservabilityCorrelation = (
  config: Pick<
    ApiConfig,
    | "FEDERIS_LLM_OBSERVABILITY_MODE"
    | "FEDERIS_OBSERVABILITY_CORRELATION_MODE"
    | "FEDERIS_OBSERVABILITY_TRACE_UI_URL"
    | "FEDERIS_OBSERVABILITY_LOG_SEARCH_URL"
    | "FEDERIS_OBSERVABILITY_LOG_SEARCH_INDEX"
    | "FEDERIS_OBSERVABILITY_METRICS_UI_URL"
  >,
  input: {
    filters?: AuditEventFilters;
    events?: AuditEvent[];
  } = {}
): ObservabilityCorrelation => {
  const requestIds = unique([
    input.filters?.requestId,
    ...(input.events ?? []).map((event) => event.requestId)
  ]);
  const traceIds = unique([
    input.filters?.traceId,
    ...(input.events ?? []).map((event) => event.traceId)
  ]);
  const links: ObservabilityCorrelationLink[] = [];

  if (config.FEDERIS_OBSERVABILITY_TRACE_UI_URL) {
    const baseUrl = trimTrailingSlash(config.FEDERIS_OBSERVABILITY_TRACE_UI_URL);

    const onlyTraceId = traceIds[0];

    if (traceIds.length === 1 && onlyTraceId) {
      links.push({
        id: "jaeger-trace",
        label: "Jaeger trace",
        kind: "trace",
        url: `${baseUrl}/trace/${encodeURIComponent(onlyTraceId)}`,
        query: `traceId=${onlyTraceId}`
      });
    } else {
      links.push({
        id: "jaeger-search",
        label: "Jaeger trace search",
        kind: "trace",
        url: `${baseUrl}/search?service=federis-ai-api`,
        query:
          traceIds.length > 0
            ? `traceId in (${traceIds.join(", ")})`
            : "service=federis-ai-api"
      });
    }
  }

  if (config.FEDERIS_OBSERVABILITY_LOG_SEARCH_URL) {
    const logQuery = buildLogQuery({ requestIds, traceIds });
    const baseUrl = trimTrailingSlash(
      config.FEDERIS_OBSERVABILITY_LOG_SEARCH_URL
    );

    links.push({
      id: "opensearch-logs",
      label: "OpenSearch correlated logs",
      kind: "logs",
      url: `${baseUrl}/${encodeURIComponent(
        config.FEDERIS_OBSERVABILITY_LOG_SEARCH_INDEX
      )}/_search?q=${encodeURIComponent(logQuery)}`,
      query: logQuery
    });
  }

  if (config.FEDERIS_OBSERVABILITY_METRICS_UI_URL) {
    const metricQuery =
      requestIds.length > 0
        ? `federis_requests_total{request_id="${requestIds[0]}"}`
        : "federis_requests_total";
    const baseUrl = trimTrailingSlash(
      config.FEDERIS_OBSERVABILITY_METRICS_UI_URL
    );

    links.push({
      id: "metrics-query",
      label: "Metrics investigation",
      kind: "metrics",
      url: `${baseUrl}/graph?g0.expr=${encodeURIComponent(metricQuery)}`,
      query: metricQuery
    });
  }

  return {
    mode:
      config.FEDERIS_OBSERVABILITY_CORRELATION_MODE === "enabled"
        ? "configured"
        : "disabled",
    traceSearchEnabled: Boolean(config.FEDERIS_OBSERVABILITY_TRACE_UI_URL),
    logSearchEnabled: Boolean(config.FEDERIS_OBSERVABILITY_LOG_SEARCH_URL),
    metricsSearchEnabled: Boolean(config.FEDERIS_OBSERVABILITY_METRICS_UI_URL),
    llmTraceExportEnabled: config.FEDERIS_LLM_OBSERVABILITY_MODE === "otlp",
    ...(config.FEDERIS_OBSERVABILITY_LOG_SEARCH_URL
      ? { logIndex: config.FEDERIS_OBSERVABILITY_LOG_SEARCH_INDEX }
      : {}),
    links
  };
};
