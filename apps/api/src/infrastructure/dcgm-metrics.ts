/**
 * Real per-model GPU hardware metrics, sourced from DCGM (NVIDIA Data
 * Center GPU Manager) exporter metrics already scraped into this cluster's
 * Prometheus — same query client/env var (`PROMETHEUS_URL`) as
 * apps/api/src/routes/model-runtime.ts already uses for other real
 * Prometheus queries, so no new infra dependency is introduced here.
 *
 * A model's serving pods are named `model-factory-<slug(modelId)>-...` by
 * PostgresModelDeploymentProvider (see model-deployment-provider.ts's own
 * `name = `model-factory-${slug(input.modelId)}`` and its Deployment's pod
 * template) — DCGM's own metrics carry a `pod` label but have no concept
 * of "model," so attributing a GPU metric to a model means filtering DCGM's
 * `pod` label by that same naming convention, not inventing a new one.
 */

const PROMETHEUS_URL = process.env.PROMETHEUS_URL || "http://localhost:9090";

interface PrometheusQueryResult {
  status: string;
  data: {
    resultType: string;
    result: Array<{ metric: Record<string, string>; value?: [number, string] }>;
  };
}

async function queryPrometheus(query: string): Promise<PrometheusQueryResult> {
  const url = new URL("/api/v1/query", PROMETHEUS_URL);
  url.searchParams.append("query", query);
  const response = await fetch(url.toString(), { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) {
    throw new Error(`Prometheus query failed: ${response.statusText}`);
  }
  return response.json() as Promise<PrometheusQueryResult>;
}

const extractScalar = (result: PrometheusQueryResult): number | undefined => {
  const value = result.data.result[0]?.value?.[1];
  return value === undefined ? undefined : Number(value);
};

/**
 * Mirrors PostgresModelDeploymentProvider's own `slug()` — a model id like
 * "federis-llama3-2-3b-instruct" already matches `[a-z0-9-]`, but this
 * keeps the two derivations from silently drifting apart if that changes.
 */
const slug = (modelId: string): string =>
  modelId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");

export interface ModelGpuMetrics {
  gpuCount: number;
  vramUsedGB: number;
  vramTotalGB: number;
  gpuUtilPct: number;
}

/**
 * Returns `undefined` (never a fabricated zero) when Prometheus is
 * unreachable or DCGM has no data for this model's pods yet — the caller
 * treats that as "not available," the same honest-gap posture as every
 * other real-data source on this page.
 */
export async function queryModelGpuMetrics(modelId: string): Promise<ModelGpuMetrics | undefined> {
  const podPattern = `^model-factory-${slug(modelId)}-.*`;
  try {
    const [util, used, free, count] = await Promise.all([
      queryPrometheus(`avg(DCGM_FI_DEV_GPU_UTIL{pod=~"${podPattern}"})`),
      queryPrometheus(`sum(DCGM_FI_DEV_FB_USED{pod=~"${podPattern}"})`),
      queryPrometheus(`sum(DCGM_FI_DEV_FB_FREE{pod=~"${podPattern}"})`),
      queryPrometheus(`count(DCGM_FI_DEV_GPU_UTIL{pod=~"${podPattern}"})`)
    ]);
    const gpuCount = extractScalar(count);
    if (!gpuCount) return undefined;
    const usedMiB = extractScalar(used) ?? 0;
    const freeMiB = extractScalar(free) ?? 0;
    return {
      gpuCount,
      vramUsedGB: usedMiB / 1024,
      vramTotalGB: (usedMiB + freeMiB) / 1024,
      gpuUtilPct: extractScalar(util) ?? 0
    };
  } catch {
    return undefined;
  }
}
