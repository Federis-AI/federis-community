import { describe, expect, it } from "vitest";

import { InMemoryPrefixCacheRouter } from "../src/prefix-cache.js";

describe("InMemoryPrefixCacheRouter", () => {
  it("computes deterministic hash for same inputs", () => {
    const cache = new InMemoryPrefixCacheRouter();
    const h1 = cache.computePrefixHash("system prompt", "doc1,doc2");
    const h2 = cache.computePrefixHash("system prompt", "doc1,doc2");
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(16);
  });

  it("produces different hashes for different inputs", () => {
    const cache = new InMemoryPrefixCacheRouter();
    const h1 = cache.computePrefixHash("prompt A", "ctx1");
    const h2 = cache.computePrefixHash("prompt B", "ctx1");
    expect(h1).not.toBe(h2);
  });

  it("records and retrieves affinity", async () => {
    const cache = new InMemoryPrefixCacheRouter();
    const hash = cache.computePrefixHash("sys", "ctx");

    expect(await cache.getAffinity(hash)).toBeNull();
    await cache.recordAffinity(hash, "instance-1");

    const affinity = await cache.getAffinity(hash);
    expect(affinity?.instanceId).toBe("instance-1");
    expect(affinity?.hitCount).toBe(1);
  });

  it("increments hitCount on repeated affinity to same instance", async () => {
    const cache = new InMemoryPrefixCacheRouter();
    const hash = cache.computePrefixHash("sys", "ctx");

    await cache.recordAffinity(hash, "instance-1");
    await cache.recordAffinity(hash, "instance-1");
    await cache.recordAffinity(hash, "instance-1");

    const affinity = await cache.getAffinity(hash);
    expect(affinity?.hitCount).toBe(3);
  });

  it("resets hitCount when instance changes", async () => {
    const cache = new InMemoryPrefixCacheRouter();
    const hash = cache.computePrefixHash("sys", "ctx");

    await cache.recordAffinity(hash, "instance-1");
    await cache.recordAffinity(hash, "instance-1");
    await cache.recordAffinity(hash, "instance-2");

    const affinity = await cache.getAffinity(hash);
    expect(affinity?.instanceId).toBe("instance-2");
    expect(affinity?.hitCount).toBe(1);
  });

  it("resolveInstance returns affinity hit when available", async () => {
    const cache = new InMemoryPrefixCacheRouter();
    const hash = cache.computePrefixHash("sys", "ctx");
    await cache.recordAffinity(hash, "instance-1");

    const result = await cache.resolveInstance(hash, ["instance-1", "instance-2"]);
    expect(result.instanceId).toBe("instance-1");
    expect(result.affinityHit).toBe(true);
  });

  it("resolveInstance returns miss when affinity instance unavailable", async () => {
    const cache = new InMemoryPrefixCacheRouter();
    const hash = cache.computePrefixHash("sys", "ctx");
    await cache.recordAffinity(hash, "instance-1");

    const result = await cache.resolveInstance(hash, ["instance-2", "instance-3"]);
    expect(result.affinityHit).toBe(false);
    expect(["instance-2", "instance-3"]).toContain(result.instanceId);
  });

  it("tracks hit/miss stats", async () => {
    const cache = new InMemoryPrefixCacheRouter();
    const hash = cache.computePrefixHash("sys", "ctx");

    await cache.resolveInstance(hash, ["i1", "i2"]);
    const stats1 = cache.getStats();
    expect(stats1.misses).toBe(1);
    expect(stats1.hits).toBe(0);

    await cache.resolveInstance(hash, ["i1", "i2"]);
    const stats2 = cache.getStats();
    expect(stats2.hits).toBe(1);
  });

  it("evicts oldest entries when maxEntries exceeded", async () => {
    const cache = new InMemoryPrefixCacheRouter({ maxEntries: 5, evictionBatch: 2 });

    for (let i = 0; i < 6; i++) {
      await cache.recordAffinity(`hash-${i}`, `instance-${i}`);
    }

    const oldest = await cache.getAffinity("hash-0");
    expect(oldest).toBeNull();

    const recent = await cache.getAffinity("hash-5");
    expect(recent?.instanceId).toBe("instance-5");
  });

  it("throws when no instances available", async () => {
    const cache = new InMemoryPrefixCacheRouter();
    await expect(cache.resolveInstance("hash", [])).rejects.toThrow();
  });
});
