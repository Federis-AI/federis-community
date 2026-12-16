import type { ChatModelStatus } from "@federis/contracts";

import { DEFAULT_LOAD_SECONDS, loadEtaSeconds, type GpuSchedulerApi } from "./gpu-scheduling.js";
import type { HealthProbeModel, ModelHealth } from "./runtime-engine-health.js";

/**
 * Whether each chat model can answer right now, for the chat's model picker
 * — from what the platform already measures, nothing new:
 *  - a GPU-scheduled model: its scheduler state (loaded, loading with an
 *    ETA, loads on first use on an exclusive GPU, turned off on a shared one);
 *  - another self-hosted model (vLLM, Triton, Ollama): the same live probe
 *    as the admin's runtime-engine health (runtime-engine-health.ts);
 *  - an external provider's model: its LLM provider's status (degraded or
 *    disabled by an administrator).
 */
const SELF_HOSTED = new Set(["vllm", "triton", "ollama"]);

/** A self-hosted model, whose status comes from probing its own endpoint. */
export const probesItsEndpoint = (model: { runtimeTarget: string }): boolean => SELF_HOSTED.has(model.runtimeTarget);

export type StatusSources = {
  scheduler?: Pick<GpuSchedulerApi, "listNodes">;
  providers: Array<{ status: string; modelIds: string[]; runtimeEngine?: string | undefined }>;
  probe: (model: HealthProbeModel) => Promise<ModelHealth>;
  now?: () => number;
};

const fromHealth = (health: ModelHealth): ChatModelStatus => {
  switch (health.state) {
    case "READY":
      return { state: "READY" };
    case "STARTING":
      return { state: "LOADING", detail: health.detail ?? "Starting" };
    case "SCALED_DOWN":
      return { state: "SCALED_DOWN", detail: health.detail ?? "Scaled to 0 replicas" };
    case "DOWN":
      return { state: "DOWN", ...(health.detail ? { detail: health.detail } : {}) };
  }
};

export const resolveChatModelStatuses = async (
  models: HealthProbeModel[],
  sources: StatusSources
): Promise<Record<string, ChatModelStatus>> => {
  const now = sources.now ?? Date.now;
  const nodes = sources.scheduler ? await sources.scheduler.listNodes().catch(() => []) : [];
  const scheduled = new Map(
    nodes.flatMap((node) => node.residents.filter((r) => r.modelId).map((r) => [r.modelId!, { resident: r, mode: node.mode }] as const))
  );

  const entries = await Promise.all(
    models.map(async (model): Promise<[string, ChatModelStatus]> => {
      const onGpu = scheduled.get(model.id);
      if (onGpu) {
        const { resident, mode } = onGpu;
        if (resident.state === "LOADED") return [model.id, { state: "READY" }];
        if (resident.state === "LOADING") {
          return [model.id, { state: "LOADING", etaSeconds: loadEtaSeconds(resident, now()), detail: "Loading onto its GPU" }];
        }
        return [
          model.id,
          mode === "SHARED"
            ? { state: "SCALED_DOWN", detail: "Turned off on its GPU by an administrator" }
            : { state: "LOADS_ON_USE", etaSeconds: resident.lastLoadSeconds ?? DEFAULT_LOAD_SECONDS, detail: "Loads onto its GPU when used" }
        ];
      }
      const provider = sources.providers.find((p) => !p.runtimeEngine && p.modelIds.includes(model.id));
      if (provider?.status === "DISABLED") return [model.id, { state: "DOWN", detail: "Its provider is disabled by an administrator" }];
      if (provider?.status === "DEGRADED") return [model.id, { state: "DEGRADED", detail: "Its provider is degraded" }];
      if (probesItsEndpoint(model)) return [model.id, fromHealth(await sources.probe(model))];
      return [model.id, { state: "READY" }];
    })
  );
  return Object.fromEntries(entries);
};

/** Statuses kept briefly, so opening the picker never storms the model servers. */
export class ChatModelStatusCache {
  private readonly entries = new Map<string, { status: ChatModelStatus; at: number }>();
  private inFlight: Promise<unknown> | undefined;

  constructor(private readonly ttlMs = 15_000, private readonly now: () => number = Date.now) {}

  async get(
    models: HealthProbeModel[],
    resolve: (stale: HealthProbeModel[]) => Promise<Record<string, ChatModelStatus>>
  ): Promise<Record<string, ChatModelStatus>> {
    const stale = models.filter((model) => {
      const cached = this.entries.get(model.id);
      return !cached || this.now() - cached.at > this.ttlMs;
    });
    if (stale.length > 0) {
      await this.inFlight?.catch(() => undefined);
      const still = stale.filter((model) => {
        const cached = this.entries.get(model.id);
        return !cached || this.now() - cached.at > this.ttlMs;
      });
      if (still.length > 0) {
        const run = resolve(still).then((fresh) => {
          const at = this.now();
          for (const [id, status] of Object.entries(fresh)) this.entries.set(id, { status, at });
        });
        this.inFlight = run;
        await run;
      }
    }
    return Object.fromEntries(
      models.flatMap((model) => {
        const cached = this.entries.get(model.id);
        return cached ? [[model.id, cached.status]] : [];
      })
    );
  }
}
