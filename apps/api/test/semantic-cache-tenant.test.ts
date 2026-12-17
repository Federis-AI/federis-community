import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  InferenceResult,
  RetrievalResult,
  KnowledgeEmbeddingState
} from "@federis/contracts";
import {
  buildSemanticCache,
  cosineSimilarity,
  type TenantCacheEmbedding
} from "../src/infrastructure/semantic-cache.js";
import {
  KnowledgeEmbeddingService,
  type KnowledgeEmbeddingStateRepository
} from "../src/infrastructure/knowledge-embedding.js";

const redis = vi.hoisted(() => {
  const lists = new Map<string, string[]>(),
    sets = new Map<string, Set<string>>(),
    values = new Map<string, string>();
  const client = {
    isOpen: true,
    on: vi.fn(),
    connect: vi.fn(),
    quit: vi.fn(),
    disconnect: vi.fn(),
    get: async (key: string) => values.get(key) ?? null,
    incr: async (key: string) => {
      const next = Number(values.get(key) ?? 0) + 1;
      values.set(key, String(next));
      return next;
    },
    lRange: async (key: string) => [...(lists.get(key) ?? [])],
    rPush: async (key: string, value: string) => {
      lists.set(key, [...(lists.get(key) ?? []), value]);
    },
    lTrim: async (key: string, start: number) => {
      lists.set(key, (lists.get(key) ?? []).slice(start));
    },
    lRem: async (key: string, _count: number, value: string) => {
      lists.set(
        key,
        (lists.get(key) ?? []).filter((entry) => entry !== value)
      );
    },
    expire: vi.fn(async () => true),
    sAdd: async (key: string, value: string) => {
      sets.set(key, (sets.get(key) ?? new Set()).add(value));
    },
    sMembers: async (key: string) => [...(sets.get(key) ?? [])],
    sRem: async (key: string, value: string | string[]) => {
      for (const item of [value].flat()) sets.get(key)?.delete(item);
    },
    del: async (key: string | string[]) => {
      for (const item of [key].flat()) {
        lists.delete(item);
        sets.delete(item);
        values.delete(item);
      }
    }
  };
  return { client, lists, sets, values };
});
vi.mock("redis", () => ({ createClient: () => redis.client }));
const retrieval = { documents: [] } as unknown as RetrievalResult;
const answer = (text: string) => ({ answer: text }) as InferenceResult;
const key = (tenantId: string, dataDomainId = "domain") => ({
  tenantId,
  dataDomainId,
  role: "analyst"
});
const model = (modelId: string): TenantCacheEmbedding => ({
  modelId,
  dimensions: 2,
  adapter: { generateEmbeddings: vi.fn(() => [[1, 0]]) }
});
const makeCache = () => {
  const models = new Map<string, TenantCacheEmbedding>([
    ["a", model("model-a")],
    ["b", model("model-b")]
  ]);
  const fallback = { generateEmbeddings: vi.fn(() => [[1, 0]]) };
  const cache = buildSemanticCache({
    enabled: true,
    redisUrl: "redis://unused",
    embeddingProvider: fallback,
    tenantEmbeddingResolver: async (tenant) => models.get(tenant),
    maxEntriesPerBucket: 2
  });
  return { cache, models, fallback };
};
beforeEach(() => {
  redis.lists.clear();
  redis.sets.clear();
  redis.values.clear();
  vi.clearAllMocks();
});

describe("Tenant semantic cache", () => {
  it("separates tenants and model identities even with identical vectors", async () => {
    const { cache, models } = makeCache();
    await cache.store(key("a"), "question", retrieval, answer("A"));
    expect(await cache.lookup(key("b"), "question")).toBeNull();
    await cache.store(key("b"), "question", retrieval, answer("B"));
    expect((await cache.lookup(key("a"), "question"))?.inference.answer).toBe(
      "A"
    );
    expect((await cache.lookup(key("b"), "question"))?.inference.answer).toBe(
      "B"
    );
    models.set("a", model("changed"));
    expect(await cache.lookup(key("a"), "question")).toBeNull();
    expect(models.get("b")!.adapter.generateEmbeddings).toHaveBeenCalled();
  });

  it("stores no fallback vectors when resolution is absent, fails, or returns invalid vectors", async () => {
    const { cache, models, fallback } = makeCache();
    models.delete("a");
    await cache.store(key("a"), "question", retrieval, answer("A"));
    expect(await cache.lookup(key("a"), "question")).toBeNull();
    models.set("a", {
      modelId: "invalid",
      adapter: { generateEmbeddings: () => [[NaN]] }
    });
    await cache.store(key("a"), "question", retrieval, answer("A"));
    models.set("a", {
      modelId: "offline",
      adapter: {
        generateEmbeddings: () => {
          throw new Error("offline");
        }
      }
    });
    await cache.store(key("a"), "question", retrieval, answer("A"));
    expect(redis.lists.size).toBe(0);
    expect(fallback.generateEmbeddings).not.toHaveBeenCalled();
    expect(cosineSimilarity([1, 0], [1])).toBe(0);
  });

  it("bounds the entire tenant list across domains and invalidates only the requested domain", async () => {
    const { cache } = makeCache();
    for (const domain of ["one", "two", "three"])
      await cache.store(key("a", domain), "q", retrieval, answer(domain));
    expect([...redis.lists.values()][0]).toHaveLength(2);
    expect(await cache.lookup(key("a", "one"), "q")).toBeNull();
    await cache.invalidateForDataDomain("a", "two");
    expect(await cache.lookup(key("a", "two"), "q")).toBeNull();
    expect((await cache.lookup(key("a", "three"), "q"))?.inference.answer).toBe(
      "three"
    );
  });

  it("fences an embedding call already in flight when the tenant is invalidated", async () => {
    const { cache, models } = makeCache();
    let release!: (vectors: number[][]) => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    models.set("a", {
      modelId: "slow",
      adapter: {
        generateEmbeddings: () => {
          started();
          return new Promise((resolve) => {
            release = resolve;
          });
        }
      }
    });
    const pending = cache.store(key("a"), "q", retrieval, answer("stale"));
    await entered;
    await cache.invalidateForTenant!("a");
    release([[1, 0]]);
    await pending;
    expect([...redis.lists.values()].flat()).toHaveLength(0);
  });

  it("selection and confirmation hooks clear only the changing tenant and resolve its new adapter", async () => {
    const { cache, models } = makeCache();
    const states = new Map<string, KnowledgeEmbeddingState>();
    const empty = (tenantId: string): KnowledgeEmbeddingState => ({
      tenantId,
      selectedModelId: null,
      activeModelId: null,
      activeDimensions: null,
      activeIndex: null,
      targetModelId: null,
      targetDimensions: null,
      targetIndex: null,
      switchStatus: "IDLE",
      sourceDocuments: null,
      sourceChunks: null,
      indexedDocuments: null,
      indexedChunks: null,
      switchError: null,
      switchStartedAt: null,
      switchFinishedAt: null,
      updatedBy: null,
      updatedAt: null
    });
    const repository: Pick<
      KnowledgeEmbeddingStateRepository,
      "get" | "update" | "exclusive" | "background"
    > = {
      get: async (tenant) => states.get(tenant) ?? empty(tenant),
      update: async (tenant, change) => {
        const before = states.get(tenant) ?? empty(tenant);
        const after = change(before) ?? before;
        states.set(tenant, after);
        return { before, after };
      },
      exclusive: async (_tenant, work) => work(),
      background: (work) => work()
    };
    const service = new KnowledgeEmbeddingService({
      repository,
      baseIndex: "kb",
      store: {
        listTenantDocuments: async () => [],
        indexDocuments: async () => {},
        deleteTenantDocuments: async () => {}
      },
      models: async () => ({ adapter: model("new").adapter }),
      logger: { warn: vi.fn(), error: vi.fn() },
      onModelChanged: (tenant) => cache.invalidateForTenant!(tenant)
    });
    await cache.store(key("a"), "q", retrieval, answer("old"));
    await cache.store(key("b"), "q", retrieval, answer("B"));
    await service.selectModel("a", "new", 2);
    await service.whenSettled("a");
    expect(await cache.lookup(key("a"), "q")).toBeNull();
    await cache.store(key("a"), "q", retrieval, answer("between"));
    await service.confirm("a");
    models.set("a", model("new"));
    expect(await cache.lookup(key("a"), "q")).toBeNull();
    expect((await cache.lookup(key("b"), "q"))?.inference.answer).toBe("B");
    await cache.store(key("a"), "q", retrieval, answer("new"));
    expect(models.get("a")!.adapter.generateEmbeddings).toHaveBeenCalled();
  });
});
