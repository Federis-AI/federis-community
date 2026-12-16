import { describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

import { syncModelCatalogToInferenceGateway } from "../src/routes/admin.js";

const buildApp = (
  models: Array<Record<string, unknown>>,
  overrides?: {
    reloadUrl?: string;
    authToken?: string;
    providerProfiles?: Array<Record<string, unknown>>;
  }
): FastifyInstance =>
  ({
    config: {
      FEDERIS_INFERENCE_GATEWAY_CATALOG_RELOAD_URL:
        overrides?.reloadUrl ??
        "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/catalog/reload",
      FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: overrides?.authToken ?? "shared-secret"
    },
    log: { warn: vi.fn() },
    platform: {
      adminRegistry: {
        getGatewayCatalogSnapshot: vi.fn().mockResolvedValue({
          revision: 42,
          catalog: {
            catalogVersion: "test",
            updatedAt: "2026-01-01T00:00:00.000Z",
            models
          },
          operations: {
            llmProviderProfiles: overrides?.providerProfiles ?? []
          }
        })
      }
    }
  }) as unknown as FastifyInstance;

describe("syncModelCatalogToInferenceGateway", () => {
  it("does nothing when no reload URL is configured", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    try {
      await syncModelCatalogToInferenceGateway(buildApp([], { reloadUrl: "" }));
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("pushes the full live catalog to the gateway's reload endpoint with bearer auth", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp([
        {
          id: "federis-azure-foundry-phi4",
          status: "APPROVED",
          runtimeTarget: "vllm",
          providerModelId: "phi-4",
          endpointUrl: "https://example-ai.services.ai.azure.com/v1/chat/completions",
          mrmf: { lifecycleState: "ACTIVE" }
        }
      ]);

      await syncModelCatalogToInferenceGateway(app);

      expect(fetcher).toHaveBeenCalledTimes(1);
      const [url, init] = fetcher.mock.calls[0]!;
      expect(String(url)).toBe(
        "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/catalog/reload"
      );
      expect(init.method).toBe("POST");
      expect(init.headers.authorization).toBe("Bearer shared-secret");
      const body = JSON.parse(init.body);
      // Revision rides along so an authoritative-mode gateway can treat the
      // push as a trigger only; legacy static-mode gateways use the catalog.
      expect(body.revision).toBe(42);
      expect(body.catalog.models).toHaveLength(1);
      expect(body.catalog.models[0].endpointUrl).toBe(
        "https://example-ai.services.ai.azure.com/v1/chat/completions"
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("omits the authorization header when no auth token is configured", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp([], { authToken: "" });
      await syncModelCatalogToInferenceGateway(app);
      const [, init] = fetcher.mock.calls[0]!;
      expect(init.headers.authorization).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("logs a warning, does not throw, and reports the failure back to the caller when the gateway is unreachable", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("connection refused"));
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp([]);
      const result = await syncModelCatalogToInferenceGateway(app);
      // Must be a reported failure, not a swallowed void — a caller (the
      // admin API response, the UI toast) needs this to tell the operator
      // their edit didn't actually reach the gateway.
      expect(result).toEqual({
        synced: false,
        reason: "unreachable",
        detail: "connection refused"
      });
      expect(app.log.warn).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("logs a warning, does not throw, and reports the failure back to the caller when the gateway returns a non-OK response", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp([]);
      const result = await syncModelCatalogToInferenceGateway(app);
      expect(result).toEqual({
        synced: false,
        reason: "gateway_error",
        detail: "HTTP 503"
      });
      expect(app.log.warn).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports success when the gateway accepts the reload", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp([]);
      await expect(syncModelCatalogToInferenceGateway(app)).resolves.toEqual({ synced: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports not_configured (not a failure) when no reload URL is set", async () => {
    const result = await syncModelCatalogToInferenceGateway(buildApp([], { reloadUrl: "" }));
    expect(result).toEqual({ synced: false, reason: "not_configured" });
  });

  it("resolves a model's endpointUrl from the registered inference provider that lists it, without repeating the URL per model", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp(
        [
          { id: "federis-azure-foundry-kimi", status: "APPROVED", providerModelId: "kimi-k2-7-code" },
          { id: "codestral-2501", status: "APPROVED", providerModelId: "codestral-2501" }
        ],
        {
          providerProfiles: [
            {
              id: "provider-1",
              status: "VERIFIED",
              baseUrl: "https://eastus.api.cognitive.microsoft.com/openai/v1/chat/completions",
              // One provider, two models — this is the whole point: the URL
              // isn't repeated per model, it's looked up from here.
              modelIds: ["federis-azure-foundry-kimi", "codestral-2501"]
            }
          ]
        }
      );

      await syncModelCatalogToInferenceGateway(app);

      const [, init] = fetcher.mock.calls[0]!;
      const body = JSON.parse(init.body);
      expect(body.catalog.models[0].endpointUrl).toBe(
        "https://eastus.api.cognitive.microsoft.com/openai/v1/chat/completions"
      );
      expect(body.catalog.models[1].endpointUrl).toBe(
        "https://eastus.api.cognitive.microsoft.com/openai/v1/chat/completions"
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prefers a model's own explicit endpointUrl over the provider lookup", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp(
        [
          {
            id: "federis-one-off-model",
            status: "APPROVED",
            providerModelId: "one-off",
            endpointUrl: "https://explicit-override.example.com/v1/chat/completions"
          }
        ],
        {
          providerProfiles: [
            {
              id: "provider-1",
              status: "VERIFIED",
              baseUrl: "https://should-not-be-used.example.com",
              modelIds: ["federis-one-off-model"]
            }
          ]
        }
      );

      await syncModelCatalogToInferenceGateway(app);

      const [, init] = fetcher.mock.calls[0]!;
      const body = JSON.parse(init.body);
      expect(body.catalog.models[0].endpointUrl).toBe(
        "https://explicit-override.example.com/v1/chat/completions"
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores a DISABLED provider's baseUrl even if it lists the model", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp(
        [{ id: "federis-model", status: "APPROVED", providerModelId: "m1" }],
        {
          providerProfiles: [
            {
              id: "provider-1",
              status: "DISABLED",
              baseUrl: "https://disabled-provider.example.com",
              modelIds: ["federis-model"]
            }
          ]
        }
      );

      await syncModelCatalogToInferenceGateway(app);

      const [, init] = fetcher.mock.calls[0]!;
      const body = JSON.parse(init.body);
      expect(body.catalog.models[0].endpointUrl).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
