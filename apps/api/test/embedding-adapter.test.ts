import { describe, expect, it, vi } from "vitest";

import {
  buildEmbeddingAdapter,
  ExternalHttpEmbeddingAdapter
} from "../src/infrastructure/embedding-adapter.js";

describe("Embedding adapters", () => {
  it("routes production embeddings through an external HTTP provider", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>).authorization).toBe(
        "Bearer embedding-token"
      );
      expect(JSON.parse(String(init?.body))).toEqual({
        input: ["drone activity", "radar anomaly"],
        model: "federis-embedding-bge"
      });

      return new Response(
        JSON.stringify({
          data: [
            { embedding: [0.1, 0.2, 0.3] },
            { embedding: [0.4, 0.5, 0.6] }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const adapter = new ExternalHttpEmbeddingAdapter({
      endpoint: "http://embedding.retrieval-services.svc.cluster.local/v1/embeddings",
      model: "federis-embedding-bge",
      apiKey: "embedding-token",
      timeoutMs: 500,
      fetcher
    });

    await expect(
      adapter.generateEmbeddings(["drone activity", "radar anomaly"])
    ).resolves.toEqual([
      [0.1, 0.2, 0.3],
      [0.4, 0.5, 0.6]
    ]);
  });

  it("keeps deterministic embeddings as the local fallback", () => {
    const adapter = buildEmbeddingAdapter();

    expect(adapter.generateEmbeddings(["drone activity"])).toEqual([
      expect.any(Array)
    ]);
  });
});
