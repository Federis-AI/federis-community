import { describe, expect, it, vi } from "vitest";
import { dummyDocuments } from "@federis/test-data";
import type { PolicyDecision, SovereigntyDecision } from "@federis/contracts";
import {
  probeEmbeddingModel,
  knowledgeIndexName,
  NO_EMBEDDING_MODEL_MESSAGE
} from "../src/infrastructure/knowledge-embedding.js";
import { OpenSearchRetrievalProvider } from "../src/infrastructure/retrieval-providers.js";
import { ProviderBackedRetrievalEngine } from "../src/infrastructure/retrieval-engine.js";

describe("Tenant knowledge embeddings", () => {
  it("refuses mismatched, missing and inconsistent probe vectors", async () => {
    for (const vectors of [
      [[1], [1]],
      [],
      [[1, 2], [1]],
      [
        [NaN, 1],
        [1, 2]
      ]
    ]) {
      expect(
        (await probeEmbeddingModel({ generateEmbeddings: () => vectors }, 2)).ok
      ).toBe(false);
    }
    expect(
      await probeEmbeddingModel({
        generateEmbeddings: () => {
          throw new Error("offline");
        }
      })
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining("did not answer")
    });
    expect(
      await probeEmbeddingModel(
        {
          generateEmbeddings: () => [
            [1, 2],
            [3, 4]
          ]
        },
        2
      )
    ).toEqual({ ok: true, dimensions: 2 });
    expect(knowledgeIndexName("kb", "Model/A", 2)).not.toBe(
      knowledgeIndexName("kb", "model-a", 2)
    );
  });

  it("refuses ingestion with no model and reports keyword-only search on the retrieval result", async () => {
    const fallback = { generateEmbeddings: vi.fn(() => [[1, 2]]) };
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify({ hits: { hits: [] } }))
    );
    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://search",
      index: "kb",
      timeoutMs: 500,
      fetcher,
      embeddingAdapter: fallback,
      tenantEmbeddings: {
        resolve: async () => ({
          write: [],
          keywordIndex: "kb",
          reason: NO_EMBEDDING_MODEL_MESSAGE
        })
      }
    });
    await expect(
      provider.upsertDocuments([dummyDocuments[0]!])
    ).rejects.toThrow(NO_EMBEDDING_MODEL_MESSAGE);
    const degraded = vi.fn();
    await provider.search({
      question: "policy",
      tenantId: "tenant-a",
      allowedRegions: ["IN"],
      maxClassification: "SECRET",
      blockedSourceTypes: [],
      limit: 5,
      onDegraded: degraded
    });
    expect(degraded).toHaveBeenCalledWith(
      expect.stringContaining("Keyword search only")
    );
    expect(fallback.generateEmbeddings).not.toHaveBeenCalled();
    const result = await new ProviderBackedRetrievalEngine(provider).retrieve({
      question: "policy",
      tenantId: "tenant-a",
      targetRegion: "IN",
      requestedClassification: "SECRET",
      policyDecision: {
        outcome: "ALLOW",
        constraints: {
          maxClassification: "SECRET",
          allowedRegions: ["IN"],
          blockedSourceTypes: []
        },
        context: {},
        ruleResults: []
      } as unknown as PolicyDecision,
      sovereigntyDecision: {
        outcome: "ALLOW",
        allowedRegions: ["IN"],
        blockedRegions: [],
        blockedSourceTypes: []
      } as unknown as SovereigntyDecision
    });
    expect(result.degraded?.reasons).toEqual([
      expect.stringContaining("Keyword search only")
    ]);
  });

  it("writes different tenants with the same document id under distinct ids and model indices", async () => {
    const calls: { url: string; body: string }[] = [];
    const adapter = {
      generateEmbeddings: vi.fn((texts: string[]) => texts.map(() => [1, 2]))
    };
    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://search",
      index: "kb",
      timeoutMs: 500,
      fetcher: async (url, init) => {
        calls.push({ url: String(url), body: String(init?.body) });
        return new Response(JSON.stringify({ errors: false, items: [] }));
      },
      tenantEmbeddings: {
        resolve: async (tenant) => ({
          keywordIndex: "kb",
          write: [
            { modelId: tenant, index: `kb-${tenant}`, dimensions: 2, adapter }
          ]
        })
      }
    });
    await provider.upsertDocuments(
      ["a", "b"].map((tenantId) => ({
        ...dummyDocuments[0]!,
        tenantId,
        id: "shared"
      }))
    );
    const bulk = calls
      .filter((call) => call.url.endsWith("/_bulk"))
      .map((call) => JSON.parse(call.body.split("\n")[0]!));
    expect(bulk.map((entry) => entry.index._index)).toEqual(["kb-a", "kb-b"]);
    expect(bulk[0].index._id).not.toBe(bulk[1].index._id);
  });

  it("reads every scroll page with a tenant filter and releases the cursor", async () => {
    const doc = { ...dummyDocuments[0]!, tenantId: "a" };
    const requests: { url: string; init?: RequestInit }[] = [];
    let page = 0;
    const provider = new OpenSearchRetrievalProvider({
      baseUrl: "http://search",
      index: "kb",
      timeoutMs: 500,
      fetcher: async (url, init) => {
        requests.push({ url: String(url), init });
        if (String(url).endsWith("/_refresh") || init?.method === "DELETE")
          return new Response("{}");
        page++;
        return new Response(
          JSON.stringify({
            _scroll_id: "cursor",
            hits: {
              hits:
                page <= 2 ? [{ _source: { ...doc, id: `chunk-${page}` } }] : []
            }
          })
        );
      }
    });
    expect(await provider.listTenantDocuments("kb-model", "a")).toHaveLength(2);
    expect(
      JSON.parse(String(requests[1]?.init?.body)).query.bool.filter
    ).toEqual([{ term: { "tenantId.keyword": "a" } }]);
    expect(requests.at(-1)?.init?.method).toBe("DELETE");
  });
});
