import type { InferenceFabricRequest } from "@federis/contracts";
import type { PrefixCacheRouter } from "./prefix-cache.js";
import type { BatchOptimizer, InstanceHealth } from "./batch-optimizer.js";

export type ModelInstance = {
  id: string;
  url: string;
  modelId: string;
};

export type RoutingDecision = {
  instanceUrl: string;
  instanceId: string;
  reason: "single_instance" | "prefix_affinity" | "least_loaded" | "overflow" | "fallback";
  affinityHit: boolean;
};

export type ModelRouterConfig = {
  instances: ModelInstance[];
  prefixCacheRouter: PrefixCacheRouter;
  batchOptimizer: BatchOptimizer;
  healthCacheTtlMs?: number;
};

export class IntelligentModelRouter {
  private readonly instances: ModelInstance[];
  private readonly prefixCache: PrefixCacheRouter;
  private readonly optimizer: BatchOptimizer;
  private readonly healthCacheTtlMs: number;
  private readonly healthCache = new Map<string, InstanceHealth>();

  constructor(config: ModelRouterConfig) {
    this.instances = config.instances;
    this.prefixCache = config.prefixCacheRouter;
    this.optimizer = config.batchOptimizer;
    this.healthCacheTtlMs = config.healthCacheTtlMs ?? 5000;
  }

  async route(input: InferenceFabricRequest, modelId: string): Promise<RoutingDecision> {
    const eligible = this.instances.filter((i) => i.modelId === modelId);

    if (eligible.length === 0) {
      throw new Error(`No instances registered for model ${modelId}`);
    }

    if (eligible.length === 1) {
      return {
        instanceUrl: eligible[0]!.url,
        instanceId: eligible[0]!.id,
        reason: "single_instance",
        affinityHit: false
      };
    }

    const healthStates = await this.getHealthStates(eligible);
    const healthy = healthStates.filter((h) => h.healthy);

    if (healthy.length === 0) {
      return {
        instanceUrl: eligible[0]!.url,
        instanceId: eligible[0]!.id,
        reason: "fallback",
        affinityHit: false
      };
    }

    if (this.optimizer.shouldOverflow(healthStates)) {
      this.optimizer.recordOverflow();
      const best = this.optimizer.selectBestInstance(healthStates);
      return {
        instanceUrl: (best ?? healthy[0]!).url,
        instanceId: (best ?? healthy[0]!).instanceId,
        reason: "overflow",
        affinityHit: false
      };
    }

    const ragDocIds = input.retrieval.documents.map((d) => d.id).join(",");
    const prefixHash = this.prefixCache.computePrefixHash(
      `model:${input.requestedModel}|clearance:${input.user.clearance}`,
      ragDocIds
    );

    const resolved = await this.prefixCache.resolveInstance(
      prefixHash,
      healthy.map((h) => h.instanceId)
    );

    const affinityTarget = healthStates.find((h) => h.instanceId === resolved.instanceId);
    if (affinityTarget && affinityTarget.healthy && affinityTarget.gpuCacheUsage < 0.9) {
      return {
        instanceUrl: affinityTarget.url,
        instanceId: affinityTarget.instanceId,
        reason: resolved.affinityHit ? "prefix_affinity" : "least_loaded",
        affinityHit: resolved.affinityHit
      };
    }

    const best = this.optimizer.selectBestInstance(healthStates);
    if (best) {
      await this.prefixCache.recordAffinity(prefixHash, best.instanceId);
      return {
        instanceUrl: best.url,
        instanceId: best.instanceId,
        reason: "least_loaded",
        affinityHit: false
      };
    }

    return {
      instanceUrl: healthy[0]!.url,
      instanceId: healthy[0]!.instanceId,
      reason: "fallback",
      affinityHit: false
    };
  }

  private async getHealthStates(instances: ModelInstance[]): Promise<InstanceHealth[]> {
    const results: InstanceHealth[] = [];

    for (const instance of instances) {
      const cached = this.healthCache.get(instance.id);
      if (cached && Date.now() - cached.lastCheckedAt < this.healthCacheTtlMs) {
        results.push(cached);
        continue;
      }

      const health = await this.optimizer.checkInstanceHealth(instance.url);
      health.instanceId = instance.id;
      health.url = instance.url;
      this.healthCache.set(instance.id, health);
      results.push(health);
    }

    return results;
  }
}
