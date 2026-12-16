/**
 * Observability Routes
 *
 * OpenTelemetry traces and structured metrics export configuration.
 * Manages exporters (OTLP, Prometheus, Jaeger), sampling rates,
 * and provides trace/metric inspection endpoints.
 */

import type { FastifyPluginAsync } from "fastify";
import { randomUUID } from "node:crypto";

type ExporterType = "OTLP" | "PROMETHEUS" | "JAEGER" | "ZIPKIN" | "CONSOLE";
type ExporterStatus = "ACTIVE" | "DEGRADED" | "DISCONNECTED" | "TESTING";
type TraceStatus = "OK" | "ERROR" | "UNSET";

interface ObservabilityConfig {
  samplingRate: number;
  samplingStrategy: "ALWAYS_ON" | "PROBABILITY" | "RATE_LIMITING" | "PARENT_BASED";
  maxSpansPerTrace: number;
  maxAttributesPerSpan: number;
  batchExportScheduleMs: number;
  resourceAttributes: Record<string, string>;
  propagators: string[];
  enabledSignals: {
    traces: boolean;
    metrics: boolean;
    logs: boolean;
  };
}

interface Exporter {
  exporterId: string;
  name: string;
  type: ExporterType;
  status: ExporterStatus;
  endpoint: string;
  protocol: "grpc" | "http/protobuf" | "http/json";
  createdAt: string;
  updatedAt: string;
  config: Record<string, unknown>;
  stats: {
    spansExported: number;
    metricsExported: number;
    failuresLast1h: number;
    avgExportLatencyMs: number;
    lastExportAt?: string;
  };
}

interface TraceSummary {
  traceId: string;
  rootSpanName: string;
  serviceName: string;
  status: TraceStatus;
  durationMs: number;
  spanCount: number;
  startedAt: string;
  attributes: Record<string, string>;
}

interface TraceDetail {
  traceId: string;
  rootSpanName: string;
  serviceName: string;
  status: TraceStatus;
  durationMs: number;
  startedAt: string;
  spans: SpanDetail[];
}

interface SpanDetail {
  spanId: string;
  parentSpanId?: string;
  name: string;
  serviceName: string;
  kind: "SERVER" | "CLIENT" | "INTERNAL" | "PRODUCER" | "CONSUMER";
  status: TraceStatus;
  startTimeMs: number;
  durationMs: number;
  attributes: Record<string, string>;
  events: Array<{ name: string; timestampMs: number; attributes: Record<string, string> }>;
}

interface MetricDefinition {
  name: string;
  type: "COUNTER" | "GAUGE" | "HISTOGRAM" | "SUMMARY";
  unit: string;
  description: string;
  labels: string[];
  enabled: boolean;
}

const config: ObservabilityConfig = {
  samplingRate: 0.1,
  samplingStrategy: "PROBABILITY",
  maxSpansPerTrace: 512,
  maxAttributesPerSpan: 128,
  batchExportScheduleMs: 5000,
  resourceAttributes: {
    "service.name": "federis-platform",
    "service.version": "1.4.0",
    "deployment.environment": "production",
    "cloud.region": "ap-south-1"
  },
  propagators: ["tracecontext", "baggage"],
  enabledSignals: {
    traces: true,
    metrics: true,
    logs: true
  }
};

const exporters: Exporter[] = [
  {
    exporterId: "exp-001",
    name: "Primary OTLP Collector",
    type: "OTLP",
    status: "ACTIVE",
    endpoint: "https://otel-collector.observability.svc.cluster.local:4317",
    protocol: "grpc",
    createdAt: "2026-02-01T10:00:00Z",
    updatedAt: "2026-06-10T08:00:00Z",
    config: {
      compression: "gzip",
      timeout: 10000,
      headers: { "X-Tenant": "federis-platform" },
      retryEnabled: true,
      maxRetries: 3
    },
    stats: {
      spansExported: 14523891,
      metricsExported: 8912345,
      failuresLast1h: 2,
      avgExportLatencyMs: 34,
      lastExportAt: new Date(Date.now() - 5000).toISOString()
    }
  },
  {
    exporterId: "exp-002",
    name: "Prometheus Metrics Scraper",
    type: "PROMETHEUS",
    status: "ACTIVE",
    endpoint: "http://0.0.0.0:9090/metrics",
    protocol: "http/protobuf",
    createdAt: "2026-02-15T14:00:00Z",
    updatedAt: "2026-06-08T16:00:00Z",
    config: {
      scrapeInterval: "15s",
      metricsPath: "/metrics",
      enableExemplars: true,
      namespace: "federis"
    },
    stats: {
      spansExported: 0,
      metricsExported: 23456789,
      failuresLast1h: 0,
      avgExportLatencyMs: 8,
      lastExportAt: new Date(Date.now() - 15000).toISOString()
    }
  },
  {
    exporterId: "exp-003",
    name: "Jaeger Trace Backend",
    type: "JAEGER",
    status: "ACTIVE",
    endpoint: "https://jaeger-collector.observability.svc.cluster.local:14250",
    protocol: "grpc",
    createdAt: "2026-03-01T09:00:00Z",
    updatedAt: "2026-06-05T11:00:00Z",
    config: {
      compression: "gzip",
      timeout: 15000,
      agentHost: "jaeger-agent",
      agentPort: 6831
    },
    stats: {
      spansExported: 9876543,
      metricsExported: 0,
      failuresLast1h: 5,
      avgExportLatencyMs: 67,
      lastExportAt: new Date(Date.now() - 3000).toISOString()
    }
  }
];

const pastMs = (ms: number) => Date.now() - ms;

const recentTraces: TraceSummary[] = [
  {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    rootSpanName: "POST /api/query",
    serviceName: "query-engine",
    status: "OK",
    durationMs: 847,
    spanCount: 12,
    startedAt: new Date(pastMs(30000)).toISOString(),
    attributes: { "user.id": "analyst-01", "tenant.id": "tenant-prod-001", "model.route": "federis-secure-mini" }
  },
  {
    traceId: "5cf93f4688c45eb7b4df930e1f1f5847",
    rootSpanName: "POST /api/admin/workflows/execute",
    serviceName: "api-gateway",
    status: "OK",
    durationMs: 2341,
    spanCount: 28,
    startedAt: new Date(pastMs(60000)).toISOString(),
    attributes: { "user.id": "platform-admin", "workflow.id": "wf-demo-army-isr-triage", "workflow.nodes": "4" }
  },
  {
    traceId: "6dg04g5799d56fc8c5eg041f2g2g6958",
    rootSpanName: "POST /api/admin/ingestion/jobs/run-next",
    serviceName: "ingestion-worker",
    status: "OK",
    durationMs: 5623,
    spanCount: 34,
    startedAt: new Date(pastMs(120000)).toISOString(),
    attributes: { "job.type": "DOCUMENT_INGEST", "documents.indexed": "15" }
  },
  {
    traceId: "7eh15h6800e67gd9d6fh152g3h3h7069",
    rootSpanName: "GET /api/admin/overview",
    serviceName: "api-gateway",
    status: "OK",
    durationMs: 234,
    spanCount: 6,
    startedAt: new Date(pastMs(180000)).toISOString(),
    attributes: { "user.id": "devops-admin", "role": "PLATFORM_ADMIN" }
  },
  {
    traceId: "8fi26i7911f78he0e7gi263h4i4i8170",
    rootSpanName: "POST /api/query",
    serviceName: "query-engine",
    status: "ERROR",
    durationMs: 156,
    spanCount: 4,
    startedAt: new Date(pastMs(240000)).toISOString(),
    attributes: { "user.id": "analyst-03", "error.type": "SOVEREIGNTY_DENIED", "tenant.id": "tenant-external-002" }
  }
];

const traceDetails: Record<string, TraceDetail> = {
  "4bf92f3577b34da6a3ce929d0e0e4736": {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    rootSpanName: "POST /api/query",
    serviceName: "query-engine",
    status: "OK",
    durationMs: 847,
    startedAt: new Date(pastMs(30000)).toISOString(),
    spans: [
      { spanId: "span-001", name: "POST /api/query", serviceName: "api-gateway", kind: "SERVER", status: "OK", startTimeMs: 0, durationMs: 847, attributes: { "http.method": "POST", "http.url": "/api/query" }, events: [] },
      { spanId: "span-002", parentSpanId: "span-001", name: "authenticate", serviceName: "api-gateway", kind: "INTERNAL", status: "OK", startTimeMs: 2, durationMs: 15, attributes: { "auth.method": "jwt" }, events: [] },
      { spanId: "span-003", parentSpanId: "span-001", name: "policy.evaluate", serviceName: "policy-engine", kind: "CLIENT", status: "OK", startTimeMs: 18, durationMs: 45, attributes: { "policy.decision": "ALLOW" }, events: [] },
      { spanId: "span-004", parentSpanId: "span-001", name: "retrieval.search", serviceName: "query-engine", kind: "INTERNAL", status: "OK", startTimeMs: 65, durationMs: 312, attributes: { "index": "production-corpus", "results": "8" }, events: [] },
      { spanId: "span-005", parentSpanId: "span-001", name: "guardrail.check", serviceName: "guardrail-service", kind: "CLIENT", status: "OK", startTimeMs: 380, durationMs: 28, attributes: { "guardrail.passed": "true" }, events: [] },
      { spanId: "span-006", parentSpanId: "span-001", name: "llm.inference", serviceName: "model-runtime", kind: "CLIENT", status: "OK", startTimeMs: 410, durationMs: 420, attributes: { "model.id": "federis-secure-mini", "tokens.prompt": "1200", "tokens.completion": "340" }, events: [] },
      { spanId: "span-007", parentSpanId: "span-001", name: "audit.record", serviceName: "audit-vault", kind: "CLIENT", status: "OK", startTimeMs: 832, durationMs: 12, attributes: { "audit.type": "query_executed" }, events: [] }
    ]
  }
};

const metricsCatalog: MetricDefinition[] = [
  { name: "federis_query_duration_seconds", type: "HISTOGRAM", unit: "seconds", description: "Query execution duration distribution.", labels: ["tenant_id", "model_route", "status"], enabled: true },
  { name: "federis_query_total", type: "COUNTER", unit: "requests", description: "Total governed queries processed.", labels: ["tenant_id", "status", "sovereignty_region"], enabled: true },
  { name: "federis_guardrail_interventions_total", type: "COUNTER", unit: "interventions", description: "Total guardrail interventions triggered.", labels: ["guardrail_id", "action", "tenant_id"], enabled: true },
  { name: "federis_model_inference_duration_seconds", type: "HISTOGRAM", unit: "seconds", description: "Model inference latency distribution.", labels: ["model_id", "provider"], enabled: true },
  { name: "federis_audit_events_total", type: "COUNTER", unit: "events", description: "Total audit events recorded.", labels: ["event_type", "tenant_id"], enabled: true },
  { name: "federis_active_svids", type: "GAUGE", unit: "identities", description: "Current number of active SPIRE SVIDs.", labels: ["namespace", "trust_domain"], enabled: true },
  { name: "federis_ingestion_documents_processed", type: "COUNTER", unit: "documents", description: "Documents processed by ingestion pipeline.", labels: ["source_id", "status"], enabled: true },
  { name: "federis_siem_delivery_lag_seconds", type: "GAUGE", unit: "seconds", description: "SIEM event delivery lag.", labels: ["connector_id", "connector_type"], enabled: true },
  { name: "federis_policy_evaluations_total", type: "COUNTER", unit: "evaluations", description: "Policy evaluations by OPA engine.", labels: ["policy_id", "decision"], enabled: true },
  { name: "federis_certificate_expiry_seconds", type: "GAUGE", unit: "seconds", description: "Time until certificate expiry.", labels: ["identity_id", "namespace"], enabled: true },
  { name: "federis_backup_duration_seconds", type: "HISTOGRAM", unit: "seconds", description: "Backup job duration distribution.", labels: ["backup_type", "target"], enabled: true },
  { name: "federis_api_request_duration_seconds", type: "HISTOGRAM", unit: "seconds", description: "API request latency by endpoint.", labels: ["method", "route", "status_code"], enabled: true },
  { name: "federis_concurrent_users", type: "GAUGE", unit: "users", description: "Current number of authenticated sessions.", labels: ["tenant_id", "role"], enabled: true },
  { name: "federis_token_unmask_total", type: "COUNTER", unit: "requests", description: "Sensitive token unmask operations.", labels: ["outcome", "tenant_id"], enabled: true },
  { name: "federis_workflow_executions_total", type: "COUNTER", unit: "executions", description: "Agent workflow executions.", labels: ["workflow_id", "status", "tenant_id"], enabled: true }
];

export const observabilityRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/api/admin/observability/config",
    { preValidation: [app.authenticate] },
    async () => {
      return {
        productName: "Federis AI",
        config,
        generatedAt: new Date().toISOString()
      };
    }
  );

  app.put(
    "/api/admin/observability/config",
    { preValidation: [app.authenticate] },
    async (request) => {
      const body = request.body as Partial<ObservabilityConfig>;

      if (body.samplingRate !== undefined) config.samplingRate = body.samplingRate;
      if (body.samplingStrategy) config.samplingStrategy = body.samplingStrategy;
      if (body.maxSpansPerTrace !== undefined) config.maxSpansPerTrace = body.maxSpansPerTrace;
      if (body.maxAttributesPerSpan !== undefined) config.maxAttributesPerSpan = body.maxAttributesPerSpan;
      if (body.batchExportScheduleMs !== undefined) config.batchExportScheduleMs = body.batchExportScheduleMs;
      if (body.resourceAttributes) config.resourceAttributes = { ...config.resourceAttributes, ...body.resourceAttributes };
      if (body.propagators) config.propagators = body.propagators;
      if (body.enabledSignals) config.enabledSignals = { ...config.enabledSignals, ...body.enabledSignals };

      return {
        productName: "Federis AI",
        config,
        updatedAt: new Date().toISOString()
      };
    }
  );

  app.get(
    "/api/admin/observability/exporters",
    { preValidation: [app.authenticate] },
    async (request) => {
      const { type, status } = request.query as { type?: string; status?: string };
      let filtered = [...exporters];
      if (type) {
        filtered = filtered.filter((e) => e.type === type);
      }
      if (status) {
        filtered = filtered.filter((e) => e.status === status);
      }
      return {
        productName: "Federis AI",
        exporters: filtered,
        total: filtered.length,
        generatedAt: new Date().toISOString()
      };
    }
  );

  app.post(
    "/api/admin/observability/exporters",
    { preValidation: [app.authenticate] },
    async (request) => {
      const body = request.body as {
        name?: string;
        type?: string;
        endpoint?: string;
        protocol?: string;
        config?: Record<string, unknown>;
      };

      const exporter: Exporter = {
        exporterId: `exp-${randomUUID().slice(0, 8)}`,
        name: body.name || "New Exporter",
        type: (body.type as ExporterType) || "OTLP",
        status: "TESTING",
        endpoint: body.endpoint || "http://localhost:4317",
        protocol: (body.protocol as Exporter["protocol"]) || "grpc",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        config: body.config || {},
        stats: {
          spansExported: 0,
          metricsExported: 0,
          failuresLast1h: 0,
          avgExportLatencyMs: 0
        }
      };

      exporters.push(exporter);

      return {
        productName: "Federis AI",
        exporter,
        message: "Exporter created in TESTING state. Use the test endpoint to verify connectivity."
      };
    }
  );

  app.delete(
    "/api/admin/observability/exporters/:exporterId",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const { exporterId } = request.params as { exporterId: string };
      const index = exporters.findIndex((e) => e.exporterId === exporterId);
      if (index === -1) {
        return reply.status(404).send({
          productName: "Federis AI",
          error: `Exporter ${exporterId} not found.`
        });
      }

      const removed = exporters.splice(index, 1)[0]!;

      return {
        productName: "Federis AI",
        message: `Exporter ${removed.name} (${exporterId}) removed.`,
        removedAt: new Date().toISOString()
      };
    }
  );

  app.post(
    "/api/admin/observability/exporters/:exporterId/test",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const { exporterId } = request.params as { exporterId: string };
      const exporter = exporters.find((e) => e.exporterId === exporterId);
      if (!exporter) {
        return reply.status(404).send({
          productName: "Federis AI",
          error: `Exporter ${exporterId} not found.`
        });
      }

      // Simulate connectivity test
      const latencyMs = Math.floor(Math.random() * 100) + 10;
      const success = exporter.status !== "DISCONNECTED";

      if (success && exporter.status === "TESTING") {
        exporter.status = "ACTIVE";
        exporter.updatedAt = new Date().toISOString();
      }

      return {
        productName: "Federis AI",
        exporterId,
        exporterName: exporter.name,
        testResult: success ? "SUCCESS" : "FAILURE",
        latencyMs,
        protocol: exporter.protocol,
        testedAt: new Date().toISOString(),
        details: success
          ? `Successfully connected to ${exporter.type} exporter at ${exporter.endpoint}. Pipeline healthy.`
          : `Failed to reach ${exporter.endpoint}. Verify network and credentials.`
      };
    }
  );

  app.get(
    "/api/admin/observability/traces/recent",
    { preValidation: [app.authenticate] },
    async (request) => {
      const { limit, service, status } = request.query as {
        limit?: string;
        service?: string;
        status?: string;
      };

      let filtered = [...recentTraces];
      if (service) {
        filtered = filtered.filter((t) => t.serviceName === service);
      }
      if (status) {
        filtered = filtered.filter((t) => t.status === status);
      }
      const maxResults = Math.min(parseInt(limit || "20", 10), 100);
      filtered = filtered.slice(0, maxResults);

      return {
        productName: "Federis AI",
        traces: filtered,
        total: filtered.length,
        generatedAt: new Date().toISOString()
      };
    }
  );

  app.get(
    "/api/admin/observability/traces/:traceId",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const { traceId } = request.params as { traceId: string };
      const detail = traceDetails[traceId];
      if (!detail) {
        // Return a minimal trace if not in our detail store
        const summary = recentTraces.find((t) => t.traceId === traceId);
        if (!summary) {
          return reply.status(404).send({
            productName: "Federis AI",
            error: `Trace ${traceId} not found.`
          });
        }
        return {
          productName: "Federis AI",
          trace: {
            traceId: summary.traceId,
            rootSpanName: summary.rootSpanName,
            serviceName: summary.serviceName,
            status: summary.status,
            durationMs: summary.durationMs,
            startedAt: summary.startedAt,
            spans: []
          },
          message: "Full span detail not available for this trace. Only summary returned."
        };
      }
      return {
        productName: "Federis AI",
        trace: detail
      };
    }
  );

  app.get(
    "/api/admin/observability/metrics/catalog",
    { preValidation: [app.authenticate] },
    async (request) => {
      const { type, enabled } = request.query as { type?: string; enabled?: string };
      let filtered = [...metricsCatalog];
      if (type) {
        filtered = filtered.filter((m) => m.type === type);
      }
      if (enabled !== undefined) {
        const isEnabled = enabled === "true";
        filtered = filtered.filter((m) => m.enabled === isEnabled);
      }
      return {
        productName: "Federis AI",
        metrics: filtered,
        total: filtered.length,
        generatedAt: new Date().toISOString()
      };
    }
  );

  app.get(
    "/api/admin/observability/stats",
    { preValidation: [app.authenticate] },
    async () => {
      const totalSpansExported = exporters.reduce((sum, e) => sum + e.stats.spansExported, 0);
      const totalMetricsExported = exporters.reduce((sum, e) => sum + e.stats.metricsExported, 0);
      const totalFailures = exporters.reduce((sum, e) => sum + e.stats.failuresLast1h, 0);
      const activeExporters = exporters.filter((e) => e.status === "ACTIVE").length;
      const avgLatency = exporters.length > 0
        ? Math.round(exporters.reduce((sum, e) => sum + e.stats.avgExportLatencyMs, 0) / exporters.length)
        : 0;

      return {
        productName: "Federis AI",
        stats: {
          pipeline: {
            samplingRate: config.samplingRate,
            samplingStrategy: config.samplingStrategy,
            enabledSignals: config.enabledSignals,
            propagators: config.propagators
          },
          exporters: {
            total: exporters.length,
            active: activeExporters,
            degraded: exporters.filter((e) => e.status === "DEGRADED").length,
            disconnected: exporters.filter((e) => e.status === "DISCONNECTED").length
          },
          throughput: {
            totalSpansExported,
            totalMetricsExported,
            failuresLast1h: totalFailures,
            avgExportLatencyMs: avgLatency,
            spansPerSecond: Math.round(totalSpansExported / 86400),
            metricsPerSecond: Math.round(totalMetricsExported / 86400)
          },
          catalog: {
            totalMetrics: metricsCatalog.length,
            enabledMetrics: metricsCatalog.filter((m) => m.enabled).length,
            byType: {
              counter: metricsCatalog.filter((m) => m.type === "COUNTER").length,
              gauge: metricsCatalog.filter((m) => m.type === "GAUGE").length,
              histogram: metricsCatalog.filter((m) => m.type === "HISTOGRAM").length,
              summary: metricsCatalog.filter((m) => m.type === "SUMMARY").length
            }
          }
        },
        generatedAt: new Date().toISOString()
      };
    }
  );
};
