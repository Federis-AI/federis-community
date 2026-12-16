import {
  MetricsSnapshotSchema,
  QueryResponseSchema
} from "@federis/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";

const buildConfig = () => ({
  FEDERIS_API_HOST: "0.0.0.0",
  FEDERIS_API_PORT: 4000,
  FEDERIS_RATE_LIMIT_WINDOW_MS: 60_000,
  FEDERIS_RATE_LIMIT_MAX: 20,
  FEDERIS_ALLOWED_ORIGINS: "*",
  FEDERIS_ENABLE_DEMO_FAILURES: true,
  FEDERIS_REQUIRE_SECURE_BOOTSTRAP: true,
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
  FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local",
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file" as const,
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true,
  FEDERIS_AUDIT_VAULT_MODE: "memory" as const,
  FEDERIS_AUDIT_VAULT_DIR: ".federis/test-audit",
  FEDERIS_AUDIT_VAULT_ANCHOR_INTERVAL: 1,
  FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "disabled" as const,
  FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: "disabled" as const,
  FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE: "absent" as const,
  FEDERIS_POLICY_ENGINE_MODE: "local" as const,
  FEDERIS_OPA_URL: "http://localhost:8181",
  FEDERIS_OPA_POLICY_PATH: "/v1/data/federis/control_plane/decision",
  FEDERIS_OPA_TIMEOUT_MS: 750,
  FEDERIS_LLM_OBSERVABILITY_MODE: "otlp" as const,
  FEDERIS_LLM_OBSERVABILITY_ENDPOINT: "http://otel.local/v1/traces",
  FEDERIS_LLM_OBSERVABILITY_TIMEOUT_MS: 750,
  FEDERIS_AUTH_MODE: "disabled" as const,
  FEDERIS_KEYCLOAK_JWKS_URL:
    "http://localhost:8080/realms/federis/protocol/openid-connect/certs",
  FEDERIS_AUTH_TIMEOUT_MS: 750
});

describe("Federis AI OTLP-compatible observability export", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exports a redacted LLM trace without changing query delivery", async () => {
    const fetcher = vi.fn(
      async (
        _input: RequestInfo | URL,
        _init?: RequestInit
      ): Promise<Response> => {
        void _input;
        void _init;

        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: {
            "content-type": "application/json"
          }
        });
      }
    );
    vi.stubGlobal("fetch", fetcher);
    const app = createApp({ config: buildConfig() });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/query",
        payload: {
          userId: "analyst_l2_india",
          question:
            "Summarize drone activity in the western corridor for account 1234567890123456 and notify ops@federis.test.",
          targetRegion: "IN",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-mini"
        }
      });
      const body = QueryResponseSchema.parse(response.json());
      const otlpCall = fetcher.mock.calls.find(
        ([input]) => String(input) === "http://otel.local/v1/traces"
      );
      expect(otlpCall).toBeDefined();
      const requestBody = JSON.parse(String(otlpCall?.[1]?.body));
      const span = requestBody.resourceSpans[0].scopeSpans[0].spans[0];

      expect(body.finalStatus).toBe("ANSWERED");
      expect(response.headers["x-federis-trace-id"]).toBe(body.traceId);
      expect(response.headers["x-federis-request-id"]).toBe(body.requestId);
      expect(otlpCall?.[0]).toBe("http://otel.local/v1/traces");
      expect(otlpCall?.[1]?.headers).toMatchObject({
        "content-type": "application/json"
      });
      expect(span.traceId).toMatch(/^[a-f0-9]{32}$/);
      expect(span.spanId).toMatch(/^[a-f0-9]{16}$/);
      expect(span.attributes).toEqual(
        expect.arrayContaining([
          { key: "federis.trace_id", value: { stringValue: body.traceId } },
          { key: "federis.request_id", value: { stringValue: body.requestId } }
        ])
      );
      expect(JSON.stringify(requestBody)).toContain("[REDACTED_ACCOUNT]");
      expect(JSON.stringify(requestBody)).toContain("[REDACTED_EMAIL]");
      expect(JSON.stringify(requestBody)).not.toContain("1234567890123456");
      expect(JSON.stringify(requestBody)).not.toContain("ops@federis.test");
    } finally {
      await app.close();
    }
  });

  it("records exporter failures without failing the sovereign request path", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unavailable", { status: 503 }))
    );
    const app = createApp({ config: buildConfig() });

    try {
      const queryResponse = await app.inject({
        method: "POST",
        url: "/api/query",
        payload: {
          userId: "analyst_l2_india",
          question: "Summarize drone activity in the western corridor.",
          targetRegion: "IN",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-mini"
        }
      });
      const metricsResponse = await app.inject({
        method: "GET",
        url: "/api/metrics"
      });
      const metrics = MetricsSnapshotSchema.parse(metricsResponse.json());

      expect(queryResponse.statusCode).toBe(200);
      expect(metrics.counters.llm_observability_export_failures_total).toBe(1);
    } finally {
      await app.close();
    }
  });
});
