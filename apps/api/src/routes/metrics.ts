import { MetricsSnapshotSchema } from "@federis/contracts";
import type { FastifyPluginAsync } from "fastify";

// Serialize metrics snapshot as Prometheus text format (OpenMetrics-compatible).
// KEDA's Prometheus trigger scrapes this endpoint to drive inference autoscaling.
const toPrometheusText = (snapshot: ReturnType<typeof MetricsSnapshotSchema.parse>): string => {
  const lines: string[] = [
    `# HELP federis_up Federis AI platform health (1 = up)`,
    `# TYPE federis_up gauge`,
    `federis_up 1`
  ];

  for (const [name, value] of Object.entries(snapshot.counters)) {
    const sanitized = name.replace(/[^a-zA-Z0-9_]/g, "_");
    // Counter keys already carry a "_total" suffix at the call site
    // (e.g. "requests_total", "auth_rejections_total") — don't double it up
    // into "requests_total_total", which broke every doc/dashboard/alert
    // written against the documented names.
    const metricName = sanitized.endsWith("_total") ? sanitized : `${sanitized}_total`;
    lines.push(`# TYPE ${metricName} counter`);
    lines.push(`${metricName} ${value}`);
  }

  for (const [name, value] of Object.entries(snapshot.timingsMs)) {
    const metricName = name.replace(/[^a-zA-Z0-9_]/g, "_");
    lines.push(`# TYPE ${metricName}_duration_ms gauge`);
    lines.push(`${metricName}_duration_ms ${value}`);
  }

  for (const [provider, state] of Object.entries(snapshot.circuitState)) {
    const providerLabel = provider.replace(/[^a-zA-Z0-9_]/g, "_");
    const stateValue = state === "CLOSED" ? 0 : state === "DEGRADED" ? 1 : 2;
    lines.push(`# TYPE federis_circuit_state gauge`);
    lines.push(`federis_circuit_state{provider="${providerLabel}"} ${stateValue}`);
  }

  // Gauges — includes federis_inference_queue_depth used by KEDA ScaledObject
  for (const [name, value] of Object.entries(snapshot.gauges ?? {})) {
    const metricName = name.replace(/[^a-zA-Z0-9_]/g, "_");
    lines.push(`# HELP ${metricName} Federis AI platform gauge`);
    lines.push(`# TYPE ${metricName} gauge`);
    lines.push(`${metricName} ${value}`);
  }

  return lines.join("\n") + "\n";
};

export const metricsRoutes: FastifyPluginAsync = async (app) => {
  // JSON snapshot — used by the admin dashboard
  app.get("/api/metrics", async () =>
    MetricsSnapshotSchema.parse(app.platform.metricsRegistry.snapshot())
  );

  // Prometheus text format — scraped by ServiceMonitor / KEDA Prometheus trigger
  app.get("/metrics", async (_request, reply) => {
    const snapshot = MetricsSnapshotSchema.parse(app.platform.metricsRegistry.snapshot());
    reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    return toPrometheusText(snapshot);
  });
};
