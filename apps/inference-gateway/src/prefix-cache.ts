import { createHash } from "node:crypto";

export type PrefixAffinity = {
  instanceId: string;
  lastSeenAt: number;
  hitCount: number;
};

export interface PrefixCacheRouter {
  computePrefixHash(systemPrompt: string, ragContext: string): string;
  getAffinity(prefixHash: string): Promise<PrefixAffinity | null>;
  recordAffinity(prefixHash: string, instanceId: string): Promise<void>;
  resolveInstance(
    prefixHash: string,
    availableInstances: string[]
  ): Promise<{ instanceId: string; affinityHit: boolean }>;
  getStats(): { hits: number; misses: number; hitRate: number };
}

const DEFAULT_MAX_ENTRIES = 10000;
const DEFAULT_EVICTION_BATCH = 2000;

export class InMemoryPrefixCacheRouter implements PrefixCacheRouter {
  private readonly affinities = new Map<string, PrefixAffinity>();
  private readonly maxEntries: number;
  private readonly evictionBatch: number;
  private hits = 0;
  private misses = 0;

  constructor(options?: { maxEntries?: number; evictionBatch?: number }) {
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.evictionBatch = options?.evictionBatch ?? DEFAULT_EVICTION_BATCH;
  }

  computePrefixHash(systemPrompt: string, ragContext: string): string {
    const content = `${systemPrompt}\x00${ragContext}`;
    return createHash("sha256").update(content).digest("hex").slice(0, 16);
  }

  async getAffinity(prefixHash: string): Promise<PrefixAffinity | null> {
    return this.affinities.get(prefixHash) ?? null;
  }

  async recordAffinity(prefixHash: string, instanceId: string): Promise<void> {
    if (this.affinities.size >= this.maxEntries) {
      this.evictOldest();
    }

    const existing = this.affinities.get(prefixHash);
    this.affinities.set(prefixHash, {
      instanceId,
      lastSeenAt: Date.now(),
      hitCount: existing && existing.instanceId === instanceId
        ? existing.hitCount + 1
        : 1
    });
  }

  async resolveInstance(
    prefixHash: string,
    availableInstances: string[]
  ): Promise<{ instanceId: string; affinityHit: boolean }> {
    if (availableInstances.length === 0) {
      throw new Error("No available inference instances for routing.");
    }

    if (availableInstances.length === 1) {
      return { instanceId: availableInstances[0]!, affinityHit: false };
    }

    const affinity = this.affinities.get(prefixHash);
    if (affinity && availableInstances.includes(affinity.instanceId)) {
      this.hits++;
      await this.recordAffinity(prefixHash, affinity.instanceId);
      return { instanceId: affinity.instanceId, affinityHit: true };
    }

    this.misses++;
    const selected = availableInstances[
      Math.floor(Math.random() * availableInstances.length)
    ]!;
    await this.recordAffinity(prefixHash, selected);
    return { instanceId: selected, affinityHit: false };
  }

  getStats(): { hits: number; misses: number; hitRate: number } {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? this.hits / total : 0
    };
  }

  private evictOldest(): void {
    const entries = [...this.affinities.entries()]
      .sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);

    const toEvict = entries.slice(0, this.evictionBatch);
    for (const [key] of toEvict) {
      this.affinities.delete(key);
    }
  }
}
