import { QueryResponseSchema } from "@federis/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";

// /api/query's webSearch flag reuses chat.ts's public web search capability
// (see routes/query.ts's augmentQuestionWithWebResults) — restricted to
// PUBLIC-classified requests, same context-leakage rule chat.ts already
// enforces for its own manual toggle.
describe("/api/query webSearch", () => {
  let app: ReturnType<typeof createApp>;

  afterEach(async () => {
    await app.close();
  });

  const basePayload = {
    userId: "analyst_l2_india",
    question: "What is the current weather in Delhi?",
    targetRegion: "IN" as const,
    requestedModel: "federis-secure-mini"
  };

  it("calls the web search provider and answers successfully when classification is PUBLIC", async () => {
    const searchPublicWeb = vi.fn(async () => ({
      results: [
        { title: "Delhi weather", url: "https://example.test/weather", excerpt: "Sunny, 28C.", score: 0.9 }
      ]
    }));
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      },
      chatPublicWebSearchProvider: {
        id: "test-web-search",
        enabled: true,
        searchPublicWeb
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: { ...basePayload, requestedClassification: "PUBLIC", webSearch: true }
    });

    expect(response.statusCode).toBe(200);
    const body = QueryResponseSchema.parse(response.json());
    expect(body.finalStatus).toBe("ANSWERED");
    expect(searchPublicWeb).toHaveBeenCalledWith({
      query: basePayload.question,
      limit: 5
    });
  });

  it("never calls the web search provider when webSearch is omitted", async () => {
    const searchPublicWeb = vi.fn(async () => ({ results: [] }));
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      },
      chatPublicWebSearchProvider: {
        id: "test-web-search",
        enabled: true,
        searchPublicWeb
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: { ...basePayload, requestedClassification: "PUBLIC" }
    });

    expect(response.statusCode).toBe(200);
    expect(searchPublicWeb).not.toHaveBeenCalled();
  });

  it("rejects webSearch on a non-PUBLIC request to prevent context leakage", async () => {
    const searchPublicWeb = vi.fn(async () => ({ results: [] }));
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      },
      chatPublicWebSearchProvider: {
        id: "test-web-search",
        enabled: true,
        searchPublicWeb
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: { ...basePayload, requestedClassification: "SECRET", webSearch: true }
    });

    expect(response.statusCode).toBe(403);
    expect(searchPublicWeb).not.toHaveBeenCalled();
  });

  it("rejects webSearch when the provider is administratively disabled", async () => {
    const searchPublicWeb = vi.fn(async () => ({ results: [] }));
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      },
      chatPublicWebSearchProvider: {
        id: "test-web-search",
        enabled: false,
        searchPublicWeb
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: { ...basePayload, requestedClassification: "PUBLIC", webSearch: true }
    });

    expect(response.statusCode).toBe(403);
    expect(searchPublicWeb).not.toHaveBeenCalled();
  });

  it("still answers successfully when the search provider throws (fail-open, same posture as chat.ts)", async () => {
    const searchPublicWeb = vi.fn(async () => {
      throw new Error("unexpected connection reset");
    });
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      },
      chatPublicWebSearchProvider: {
        id: "test-web-search",
        enabled: true,
        searchPublicWeb
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: { ...basePayload, requestedClassification: "PUBLIC", webSearch: true }
    });

    expect(response.statusCode).toBe(200);
    const body = QueryResponseSchema.parse(response.json());
    expect(body.finalStatus).toBe("ANSWERED");
  });
});
