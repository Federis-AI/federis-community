import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";

import { requireWriteAccess } from "../middleware/require-role.js";

interface PrometheusQueryResult {
  status: string;
  data: {
    resultType: string;
    result: Array<{
      metric: Record<string, string>;
      value?: [number, string];
      values?: Array<[number, string]>;
    }>;
  };
}

const PROMETHEUS_URL = process.env.PROMETHEUS_URL || "http://localhost:9090";

async function queryPrometheus(query: string, time?: number): Promise<PrometheusQueryResult> {
  const url = new URL("/api/v1/query", PROMETHEUS_URL);
  url.searchParams.append("query", query);
  if (time) {
    url.searchParams.append("time", time.toString());
  }

  const response = await fetch(url.toString(), {
    signal: AbortSignal.timeout(5_000)
  });
  if (!response.ok) {
    throw new Error(`Prometheus query failed: ${response.statusText}`);
  }

  return response.json() as Promise<PrometheusQueryResult>;
}

async function queryPrometheusRange(
  query: string,
  start: number,
  end: number,
  step: string = "15s"
): Promise<PrometheusQueryResult> {
  const url = new URL("/api/v1/query_range", PROMETHEUS_URL);
  url.searchParams.append("query", query);
  url.searchParams.append("start", start.toString());
  url.searchParams.append("end", end.toString());
  url.searchParams.append("step", step);

  const response = await fetch(url.toString(), {
    signal: AbortSignal.timeout(5_000)
  });
  if (!response.ok) {
    throw new Error(`Prometheus range query failed: ${response.statusText}`);
  }

  return response.json() as Promise<PrometheusQueryResult>;
}

function extractScalar(result: PrometheusQueryResult): number {
  if (result.data.result.length === 0) return 0;
  const firstResult = result.data.result[0];
  if (!firstResult || !firstResult.value) return 0;
  return parseFloat(firstResult.value[1]);
}

function extractTimeSeries(result: PrometheusQueryResult): Array<{ timestamp: number; value: number }> {
  if (result.data.result.length === 0) return [];
  const firstResult = result.data.result[0];
  if (!firstResult) return [];
  const values = firstResult.values || [];
  return values.map(([timestamp, value]) => ({
    timestamp,
    value: parseFloat(value),
  }));
}

function parseDuration(duration: string): number {
  const match = duration.match(/^(\d+)([smhd])$/);
  if (!match) throw new Error(`Invalid duration format: ${duration}`);
  const value = parseInt(match[1]!);
  const unit = match[2]!;
  const multipliers: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
  return value * (multipliers[unit] ?? 1);
}

function forecastLinear(
  series: Array<{ timestamp: number; value: number }>,
  days: number
): Array<{ timestamp: number; value: number }> {
  if (series.length < 2) return [];

  const n = series.length;
  let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;

  series.forEach((point, i) => {
    sumX += i;
    sumY += point.value;
    sumXY += i * point.value;
    sumX2 += i * i;
  });

  const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
  const intercept = (sumY - slope * sumX) / n;

  const forecast: Array<{ timestamp: number; value: number }> = [];
  const lastTimestamp = series[series.length - 1]!.timestamp;

  for (let i = 1; i <= days; i++) {
    const x = n + i;
    forecast.push({
      timestamp: lastTimestamp + i * 86400,
      value: Math.round(Math.max(0, slope * x + intercept) * 100) / 100,
    });
  }

  return forecast;
}

function calculateForecastConfidence(series: Array<{ timestamp: number; value: number }>): number {
  if (series.length < 2) return 0;
  const values = series.map((p) => p.value);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / values.length;
  const coefficientOfVariation = Math.sqrt(variance) / mean;
  return Math.max(0, Math.min(1, 1 - coefficientOfVariation));
}

function generateCapacityAlerts(
  gpuUtilSeries: Array<{ timestamp: number; value: number }>,
  queueSeries: Array<{ timestamp: number; value: number }>
): Array<{ severity: string; message: string; metric: string }> {
  const alerts: Array<{ severity: string; message: string; metric: string }> = [];

  if (gpuUtilSeries.length > 0) {
    const currentGpuUtil = gpuUtilSeries[gpuUtilSeries.length - 1]!.value;
    if (currentGpuUtil > 90) {
      alerts.push({ severity: "critical", message: `GPU utilization at ${currentGpuUtil.toFixed(1)}% - immediate scaling required`, metric: "gpu_utilization" });
    } else if (currentGpuUtil > 80) {
      alerts.push({ severity: "warning", message: `GPU utilization at ${currentGpuUtil.toFixed(1)}% - consider scaling soon`, metric: "gpu_utilization" });
    }
  }

  if (queueSeries.length > 0) {
    const currentQueueDepth = queueSeries[queueSeries.length - 1]!.value;
    if (currentQueueDepth > 100) {
      alerts.push({ severity: "critical", message: `Queue depth at ${currentQueueDepth.toFixed(0)} - requests backing up`, metric: "queue_depth" });
    } else if (currentQueueDepth > 50) {
      alerts.push({ severity: "warning", message: `Queue depth at ${currentQueueDepth.toFixed(0)} - monitor closely`, metric: "queue_depth" });
    }
  }

  return alerts;
}

export const modelRuntimeRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // Block AUDIT_OFFICER and ANALYST_L2 from all mutating operations in this plugin.
  app.addHook("preHandler", async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      return;
    }
    return requireWriteAccess(app)(request, reply);
  });

  app.get(
    "/api/admin/runtime/models/:modelId/metrics",
    { preValidation: [app.authenticate] },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const { modelId } = request.params as { modelId: string };
      const { window: timeWindow = "5m" } = request.query as { window?: string };

      const [
        tokensPerSecResult, requestsPerMinResult, errorRateResult,
        queueDepthResult, gpuMemoryResult, latencyP50Result,
        latencyP99Result, activeBatchesResult, throughputResult, cacheHitRateResult,
      ] = await Promise.all([
        queryPrometheus(`rate(model_tokens_generated_total{model_id="${modelId}"}[${timeWindow}])`),
        queryPrometheus(`rate(model_inference_requests_total{model_id="${modelId}"}[${timeWindow}]) * 60`),
        queryPrometheus(`rate(model_inference_errors_total{model_id="${modelId}"}[${timeWindow}]) / rate(model_inference_requests_total{model_id="${modelId}"}[${timeWindow}]) * 100`),
        queryPrometheus(`model_queue_depth{model_id="${modelId}"}`),
        queryPrometheus(`model_gpu_memory_used_bytes{model_id="${modelId}"} / model_gpu_memory_total_bytes{model_id="${modelId}"} * 100`),
        queryPrometheus(`histogram_quantile(0.5, rate(model_inference_duration_seconds_bucket{model_id="${modelId}"}[${timeWindow}])) * 1000`),
        queryPrometheus(`histogram_quantile(0.99, rate(model_inference_duration_seconds_bucket{model_id="${modelId}"}[${timeWindow}])) * 1000`),
        queryPrometheus(`model_active_batches{model_id="${modelId}"}`),
        queryPrometheus(`rate(model_inference_requests_total{model_id="${modelId}"}[${timeWindow}])`),
        queryPrometheus(`rate(model_cache_hits_total{model_id="${modelId}"}[${timeWindow}]) / (rate(model_cache_hits_total{model_id="${modelId}"}[${timeWindow}]) + rate(model_cache_misses_total{model_id="${modelId}"}[${timeWindow}])) * 100`),
      ]);

      return {
        success: true,
        data: {
          modelId,
          timestamp: Date.now(),
          timeWindow,
          performance: {
            tokensPerSecond: Math.round(extractScalar(tokensPerSecResult) * 100) / 100,
            requestsPerMinute: Math.round(extractScalar(requestsPerMinResult) * 100) / 100,
            throughput: Math.round(extractScalar(throughputResult) * 100) / 100,
            activeBatches: Math.round(extractScalar(activeBatchesResult)),
          },
          latency: {
            p50Ms: Math.round(extractScalar(latencyP50Result) * 100) / 100,
            p99Ms: Math.round(extractScalar(latencyP99Result) * 100) / 100,
          },
          reliability: {
            errorRatePercent: Math.round(extractScalar(errorRateResult) * 100) / 100,
            queueDepth: Math.round(extractScalar(queueDepthResult)),
          },
          resources: {
            gpuMemoryPercent: Math.round(extractScalar(gpuMemoryResult) * 100) / 100,
            cacheHitRatePercent: Math.round(extractScalar(cacheHitRateResult) * 100) / 100,
          },
        },
      };
    }
  );

  app.get(
    "/api/admin/runtime/models/:modelId/metrics/history",
    { preValidation: [app.authenticate] },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const { modelId } = request.params as { modelId: string };
      const { duration = "1h", step = "1m" } = request.query as { duration?: string; step?: string };

      const end = Math.floor(Date.now() / 1000);
      const start = end - parseDuration(duration);

      const [tokensTimeSeries, latencyTimeSeries, errorTimeSeries] = await Promise.all([
        queryPrometheusRange(`rate(model_tokens_generated_total{model_id="${modelId}"}[5m])`, start, end, step),
        queryPrometheusRange(`histogram_quantile(0.99, rate(model_inference_duration_seconds_bucket{model_id="${modelId}"}[5m])) * 1000`, start, end, step),
        queryPrometheusRange(`rate(model_inference_errors_total{model_id="${modelId}"}[5m]) / rate(model_inference_requests_total{model_id="${modelId}"}[5m]) * 100`, start, end, step),
      ]);

      return {
        success: true,
        data: {
          modelId,
          timeRange: { start, end },
          series: {
            tokensPerSecond: extractTimeSeries(tokensTimeSeries),
            latencyP99Ms: extractTimeSeries(latencyTimeSeries),
            errorRatePercent: extractTimeSeries(errorTimeSeries),
          },
        },
      };
    }
  );

  app.post(
    "/api/admin/runtime/models/:modelId/canary",
    { preValidation: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { modelId } = request.params as { modelId: string };
      const body = request.body as { trafficPercent?: number; version?: string; duration?: number; thresholds?: Record<string, number> } | undefined;
      const { trafficPercent, version, duration, thresholds } = body || {};

      if (!trafficPercent || trafficPercent < 0 || trafficPercent > 100) {
        return reply.status(400).send({ success: false, error: "Invalid traffic percentage (must be 0-100)" });
      }
      if (!version) {
        return reply.status(400).send({ success: false, error: "Version is required" });
      }

      const canaryConfig = {
        modelId,
        version,
        trafficPercent,
        startTime: Date.now(),
        durationMinutes: duration || 30,
        thresholds: {
          maxErrorRate: thresholds?.maxErrorRate || 5.0,
          maxLatencyP99Ms: thresholds?.maxLatencyP99Ms || 2000,
          minSuccessRate: thresholds?.minSuccessRate || 95.0,
          ...thresholds,
        },
        status: "active",
        creator: (request as any).user?.username || "admin",
      };

      return {
        success: true,
        data: {
          canaryId: `canary_${modelId}_${Date.now()}`,
          ...canaryConfig,
          message: `Canary deployment started: ${trafficPercent}% traffic to version ${version}`,
          monitoringUrl: `/api/admin/runtime/models/${modelId}/canary/status`,
        },
      };
    }
  );

  app.get(
    "/api/admin/runtime/models/:modelId/canary/status",
    { preValidation: [app.authenticate] },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const { modelId } = request.params as { modelId: string };

      const [canaryErrorRate, stableErrorRate, canaryLatency, stableLatency] = await Promise.all([
        queryPrometheus(`rate(model_inference_errors_total{model_id="${modelId}",deployment="canary"}[5m]) / rate(model_inference_requests_total{model_id="${modelId}",deployment="canary"}[5m]) * 100`),
        queryPrometheus(`rate(model_inference_errors_total{model_id="${modelId}",deployment="stable"}[5m]) / rate(model_inference_requests_total{model_id="${modelId}",deployment="stable"}[5m]) * 100`),
        queryPrometheus(`histogram_quantile(0.99, rate(model_inference_duration_seconds_bucket{model_id="${modelId}",deployment="canary"}[5m])) * 1000`),
        queryPrometheus(`histogram_quantile(0.99, rate(model_inference_duration_seconds_bucket{model_id="${modelId}",deployment="stable"}[5m])) * 1000`),
      ]);

      const canaryMetrics = { errorRatePercent: extractScalar(canaryErrorRate), latencyP99Ms: extractScalar(canaryLatency) };
      const stableMetrics = { errorRatePercent: extractScalar(stableErrorRate), latencyP99Ms: extractScalar(stableLatency) };
      const isHealthy = canaryMetrics.errorRatePercent < 5.0 && canaryMetrics.latencyP99Ms < stableMetrics.latencyP99Ms * 1.2;

      return {
        success: true,
        data: {
          modelId,
          canaryMetrics,
          stableMetrics,
          comparison: {
            errorRateDelta: canaryMetrics.errorRatePercent - stableMetrics.errorRatePercent,
            latencyDelta: canaryMetrics.latencyP99Ms - stableMetrics.latencyP99Ms,
          },
          health: { status: isHealthy ? "healthy" : "degraded", recommendation: isHealthy ? "continue" : "rollback" },
        },
      };
    }
  );

  app.post(
    "/api/admin/runtime/models/:modelId/rollback",
    { preValidation: [app.authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { modelId } = request.params as { modelId: string };
      const body = request.body as { reason?: string; targetVersion?: string } | undefined;
      const { reason, targetVersion } = body || {};

      if (!reason) {
        return reply.status(400).send({ success: false, error: "Rollback reason is required" });
      }

      return {
        success: true,
        data: {
          rollbackId: `rollback_${modelId}_${Date.now()}`,
          modelId,
          targetVersion: targetVersion || "previous",
          reason,
          initiatedBy: (request as any).user?.username || "admin",
          timestamp: Date.now(),
          status: "in_progress",
          message: `Rollback initiated for model ${modelId}`,
          estimatedCompletionSeconds: 30,
        },
      };
    }
  );

  app.get(
    "/api/admin/runtime/capacity-forecast",
    { preValidation: [app.authenticate] },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const { days = "7" } = request.query as { days?: string };
      const forecastDays = parseInt(days);
      const end = Math.floor(Date.now() / 1000);
      const start = end - 86400 * 7;

      const [requestTrend, gpuUtilTrend, queueDepthTrend] = await Promise.all([
        queryPrometheusRange("sum(rate(model_inference_requests_total[1h]))", start, end, "1h"),
        queryPrometheusRange("avg(model_gpu_memory_used_bytes) / avg(model_gpu_memory_total_bytes) * 100", start, end, "1h"),
        queryPrometheusRange("avg(model_queue_depth)", start, end, "1h"),
      ]);

      const requestSeries = extractTimeSeries(requestTrend);
      const gpuUtilSeries = extractTimeSeries(gpuUtilTrend);
      const queueSeries = extractTimeSeries(queueDepthTrend);

      const requestForecast = forecastLinear(requestSeries, forecastDays);
      const gpuForecast = forecastLinear(gpuUtilSeries, forecastDays);

      const [totalGpus, activeModels, avgLatency] = await Promise.all([
        queryPrometheus("count(model_gpu_memory_total_bytes)"),
        queryPrometheus('count(count by (model_id) (model_inference_requests_total))'),
        queryPrometheus("avg(histogram_quantile(0.5, rate(model_inference_duration_seconds_bucket[5m]))) * 1000"),
      ]);

      const currentGpuCount = extractScalar(totalGpus);
      const forecastedGpuUtil = gpuForecast.length > 0 ? gpuForecast[gpuForecast.length - 1]!.value : 0;
      const recommendedGpus = Math.ceil(currentGpuCount * (forecastedGpuUtil / 70));

      return {
        success: true,
        data: {
          current: {
            totalGpus: currentGpuCount,
            activeModels: extractScalar(activeModels),
            avgLatencyMs: Math.round(extractScalar(avgLatency) * 100) / 100,
            avgGpuUtilPercent: gpuUtilSeries.length > 0 ? Math.round(gpuUtilSeries[gpuUtilSeries.length - 1]!.value * 100) / 100 : 0,
          },
          forecast: {
            days: forecastDays,
            requestsPerSecond: requestForecast,
            gpuUtilizationPercent: gpuForecast,
          },
          recommendations: {
            gpuCount: { current: currentGpuCount, recommended: recommendedGpus, delta: recommendedGpus - currentGpuCount },
            action: recommendedGpus > currentGpuCount ? "scale_up" : recommendedGpus < currentGpuCount ? "scale_down" : "maintain",
            confidence: calculateForecastConfidence(requestSeries),
          },
          alerts: generateCapacityAlerts(gpuUtilSeries, queueSeries),
        },
      };
    }
  );
};
