import { QueryResponseSchema } from "@federis/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";

// These tests exercise routing/serving, not MRMF governance: the bundled
// catalog's HIGH/CRITICAL models carry no hallucination evidence, so the
// MRMF runtime gate runs in shadow mode here. Enforce mode is covered by the
// mrmf-runtime-eligibility and mrmf-gate-routes suites.
describe("Federis AI inference fabric routing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes approved queries through the internal inference gateway when configured", async () => {
    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe("http://gateway.local/v1/generate");
        expect((init?.headers as Record<string, string>).authorization).toBe(
          "Bearer gateway-token"
        );

        return new Response(
          JSON.stringify({
            provider: "vllm-compatible-gateway",
            model: "federis-strategic-review",
            answer:
              "Grounded assessment: Pacific ISR Situation Brief indicates coalition ISR posture in the Pacific theater remained elevated after anomalous maritime drone traffic near contested logistics lanes.",
            confidence: 0.88,
            citations: [
              {
                documentId: "doc_us_brief_001",
                title: "Pacific ISR Situation Brief",
                excerpt:
                  "Coalition ISR posture in the Pacific theater remained elevated after anomalous maritime drone traffic near contested logistics lanes.",
                region: "US",
                classification: "SECRET",
                score: 0.9
              }
            ],
            notes: ["Served by inference gateway."],
            latencyMs: 185,
            degraded: false
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json"
            }
          }
        );
      }
    );
    vi.stubGlobal("fetch", fetcher);

    const app = createApp({
      config: {
        FEDERIS_INFERENCE_FABRIC_MODE: "gateway",
        FEDERIS_INFERENCE_GATEWAY_URL: "http://gateway.local/v1/generate",
        FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS: 2_000,
        FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: "gateway-token",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true,
        FEDERIS_MRMF_GATE_MODE: "shadow"
      }
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/query",
        payload: {
          userId: "policy_admin",
          question:
            "Provide Pacific ISR governance review for maritime drone traffic.",
          targetRegion: "US",
          requestedClassification: "SECRET",
          requestedModel: "federis-strategic-review"
        }
      });

      expect(response.statusCode).toBe(200);
      const body = QueryResponseSchema.parse(response.json());
      expect(body.finalStatus).toBe("ANSWERED");
      expect(body.trace.inference.provider).toBe("vllm-compatible-gateway");
      expect(
        fetcher.mock.calls.filter(
          ([input]) => String(input) === "http://gateway.local/v1/generate"
        )
      ).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});
