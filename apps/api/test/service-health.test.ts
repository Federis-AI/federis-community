import { describe, expect, it } from "vitest";

import { buildServiceHealthChecker } from "../src/infrastructure/service-health.js";

describe("Federis AI service health checks", () => {
  it("uses the authenticated live endpoint for an inference gateway", async () => {
    const requests: Array<{ url: string; authorization?: string }> = [];
    const checker = buildServiceHealthChecker({
      pool: null,
      inferenceGatewayUrl: "http://gateway.internal:8081/v1/generate",
      inferenceGatewayAuthToken: "workload-token",
      fetcher: async (url, init) => {
        requests.push({
          url: String(url),
          authorization: (init?.headers as Record<string, string> | undefined)?.Authorization
        });
        return new Response("ok", { status: 200 });
      }
    });

    await checker.runAll();

    expect(requests).toEqual([
      {
        url: "http://gateway.internal:8081/health/live",
        authorization: "Bearer workload-token"
      }
    ]);
    expect(checker.getStatus("inferenceGateway")).toBe("HEALTHY");
  });

  it("probes OpenSearch's cluster health when the provider is OpenSearch, whatever its hostname", async () => {
    const urls: string[] = [];
    const checker = buildServiceHealthChecker({
      pool: null,
      retrievalUrl: "http://localhost:9200",
      retrievalProvider: "opensearch",
      fetcher: async (url) => {
        urls.push(String(url));
        return new Response("{}", { status: 200 });
      }
    });

    await checker.runAll();

    expect(urls).toEqual(["http://localhost:9200/_cluster/health"]);
    expect(checker.getStatus("retrievalEngine")).toBe("HEALTHY");
  });
});
