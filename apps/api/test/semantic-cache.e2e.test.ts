import { QueryResponseSchema } from "@federis/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import type {
  SemanticCache,
  SemanticCacheKey,
  SemanticCacheLookupResult
} from "../src/infrastructure/semantic-cache.js";

// A controllable fake — these tests exercise query-service.ts's WIRING
// (when it looks up, what it does on a hit vs a miss, whether guardrails
// still run on a hit), not semantic-cache.ts's own embedding/similarity
// logic (covered separately by a real-Redis smoke test of that module).
class FakeSemanticCache implements SemanticCache {
  readonly enabled = true;
  lookupResult: SemanticCacheLookupResult | null = null;
  lookupCalls: Array<{ key: SemanticCacheKey; question: string }> = [];
  storeCalls: Array<{ key: SemanticCacheKey; question: string }> = [];

  async lookup(key: SemanticCacheKey, question: string) {
    this.lookupCalls.push({ key, question });
    return this.lookupResult;
  }

  async store(key: SemanticCacheKey, question: string): Promise<void> {
    this.storeCalls.push({ key, question });
  }

  async invalidateForDataDomain(): Promise<void> {}
  async invalidateAll(): Promise<void> {}
  async close(): Promise<void> {}
}

const QUERY_PAYLOAD = {
  userId: "analyst_l2_india",
  question:
    "Summarize drone activity in the western corridor for account 1234567890123456.",
  targetRegion: "IN" as const,
  requestedClassification: "SECRET" as const,
  requestedModel: "federis-secure-mini"
};

describe("QueryService semantic-cache wiring", () => {
  let app: ReturnType<typeof createApp>;
  let fakeCache: FakeSemanticCache;

  beforeEach(() => {
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });
    fakeCache = new FakeSemanticCache();
    // Injected the same way as the real cache — a mutable field set after
    // construction, mirroring platform.ts's wiring.
    (app as unknown as { platform: { queryService: { semanticCache: SemanticCache } } })
      .platform.queryService.semanticCache = fakeCache;
  });

  afterEach(async () => {
    await app.close();
  });

  it("looks up the cache and stores on a genuine miss that answers successfully", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: QUERY_PAYLOAD
    });
    const body = QueryResponseSchema.parse(response.json());

    expect(body.finalStatus).toBe("ANSWERED");
    expect(fakeCache.lookupCalls).toHaveLength(1);
    expect(fakeCache.lookupCalls[0]?.question).toContain("Summarize drone activity");
    expect(fakeCache.lookupCalls[0]?.key.role).toBe("ANALYST_L2");

    // store() is fire-and-forget (void, not awaited) in query-service.ts —
    // give the microtask queue a tick to let it run before asserting.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeCache.storeCalls).toHaveLength(1);
    expect(fakeCache.storeCalls[0]?.key).toEqual(fakeCache.lookupCalls[0]?.key);

    // Real retrieval/inference actually ran — this was a miss, not a hit.
    const auditTypes = body.auditEvents.map((e) => e.type);
    expect(auditTypes).toContain("retrieval_executed");
    expect(auditTypes).toContain("inference_executed");
    expect(auditTypes).not.toContain("semantic_cache_hit");
  });

  it("serves a cache hit without calling retrieval/inference, but still runs guardrails and hallucination shield", async () => {
    fakeCache.lookupResult = {
      retrieval: {
        query: QUERY_PAYLOAD.question,
        documents: [],
        citations: [],
        reasoning: ["cached"],
        searchedRegions: ["IN"],
        excludedDocumentIds: [],
        evidenceScore: 0.9
      },
      inference: {
        provider: "bedrock-converse",
        model: "federis-secure-mini",
        answer: "CACHED_ANSWER_MARKER — three drone signatures observed near the western corridor.",
        confidence: 0.9,
        citations: [],
        notes: ["Served by AWS Bedrock Converse API through Federis AI governance."],
        latencyMs: 240,
        degraded: false
      },
      similarity: 0.981,
      cachedAt: Date.now() - 60_000
    };

    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: QUERY_PAYLOAD
    });
    const body = QueryResponseSchema.parse(response.json());

    expect(fakeCache.lookupCalls).toHaveLength(1);
    // Cache was hit, so a fresh answer must never have been written back.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeCache.storeCalls).toHaveLength(0);

    // The cached inference's latencyMs (240) must never leak through as if
    // it were fresh — query-service.ts overrides it to 0 on a hit.
    expect(body.trace.inference.latencyMs).toBe(0);
    expect(body.trace.inference.notes.some((n) => n.includes("Served from semantic cache"))).toBe(true);

    const auditTypes = body.auditEvents.map((e) => e.type);
    // The expensive network calls were skipped...
    expect(auditTypes).not.toContain("retrieval_executed");
    expect(auditTypes).not.toContain("inference_executed");
    expect(auditTypes).toContain("semantic_cache_hit");
    // ...but every safety check downstream of them still ran unconditionally.
    expect(auditTypes).toContain("guardrail_decided");
    expect(auditTypes).toContain("hallucination_assessed");
    expect(auditTypes).toContain("final_policy_evaluated");
  });

  it("never looks up or stores for a platform-context question, even with an enabled cache", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        ...QUERY_PAYLOAD,
        question: "What guardrails are currently active on this platform?"
      }
    });
    QueryResponseSchema.parse(response.json());

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeCache.lookupCalls).toHaveLength(0);
    expect(fakeCache.storeCalls).toHaveLength(0);
  });

  it("never looks up or stores for a live-data (weather) question, even with an enabled cache", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        ...QUERY_PAYLOAD,
        question: "What is the weather like in Mumbai right now?"
      }
    });
    QueryResponseSchema.parse(response.json());

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeCache.lookupCalls).toHaveLength(0);
    expect(fakeCache.storeCalls).toHaveLength(0);
  });
});
