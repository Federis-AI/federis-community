import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelMrmfMetadataSchema } from "@federis/contracts";

import {
  createInferenceGatewayApp,
  type InferenceGatewayConfig
} from "../src/app.js";
import { InMemoryInferenceQueueBackend } from "../src/queue.js";

const testMrmf = () => ModelMrmfMetadataSchema.parse({ lifecycleState: "ACTIVE" });

const buildConfig = (
  overrides: Partial<InferenceGatewayConfig>
): InferenceGatewayConfig => ({
  FEDERIS_INFERENCE_GATEWAY_PROBE_RATE_LIMIT_MAX: 120,
  FEDERIS_INFERENCE_GATEWAY_HOST: "127.0.0.1",
  FEDERIS_INFERENCE_GATEWAY_PORT: 8081,
  FEDERIS_INFERENCE_GATEWAY_MODE: "mock",
  FEDERIS_INFERENCE_GATEWAY_TIMEOUT_MS: 30_000,
  FEDERIS_INFERENCE_GATEWAY_MAX_REQUEST_BYTES: 41_943_040,
  FEDERIS_INFERENCE_GATEWAY_BEDROCK_REGION: "us-east-1",
  FEDERIS_INFERENCE_GATEWAY_VLLM_URL:
    "http://vllm-router.inference-services.svc.cluster.local:8000/v1/chat/completions",
  FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS: {},
  FEDERIS_INFERENCE_GATEWAY_DEFAULT_MODEL: "mistralai/Mistral-7B-Instruct-v0.3",
  FEDERIS_INFERENCE_GATEWAY_AUTH_MODE: "disabled",
  FEDERIS_INFERENCE_GATEWAY_ALLOWED_ORIGINS: "*",
  FEDERIS_INFERENCE_GATEWAY_ROLE: "api",
  FEDERIS_INFERENCE_QUEUE_MODE: "direct",
  FEDERIS_INFERENCE_QUEUE_NAME: "test-jobs",
  FEDERIS_INFERENCE_QUEUE_RESULT_TTL_SEC: 60,
  FEDERIS_INFERENCE_QUEUE_WAIT_TIMEOUT_MS: 2_000,
  FEDERIS_INFERENCE_QUEUE_POLL_INTERVAL_MS: 10,
  FEDERIS_INFERENCE_WORKER_CONCURRENCY: 1,
  FEDERIS_INFERENCE_GATEWAY_NIM_URL: "http://nim.inference-services.svc.cluster.local:8000/v1/chat/completions",
  FEDERIS_INFERENCE_PRIORITY_QUEUE_ENABLED: true,
  FEDERIS_INFERENCE_MODEL_ROUTER_ENABLED: false,
  FEDERIS_INFERENCE_MODEL_INSTANCES: [],
  FEDERIS_MFU_RECOVERY_ENABLED: false,
  FEDERIS_MFU_RECOVERY_SAMPLING_INTERVAL_MS: 2000,
  FEDERIS_MFU_RECOVERY_TARGET_MS: 5000,
  FEDERIS_MFU_RECOVERY_FLOOR: 0.3,
  FEDERIS_MFU_RECOVERY_DROP_THRESHOLD: 0.2,
  FEDERIS_MFU_THEORETICAL_PEAK_TPS: {},
  FEDERIS_INFERENCE_GATEWAY_CATALOG_POLL_INTERVAL_MS: 30_000,
  ...overrides
});

describe("Federis AI inference gateway", () => {
  let app: ReturnType<typeof createInferenceGatewayApp>;

  beforeEach(() => {
    app = createInferenceGatewayApp({
      config: buildConfig({})
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  it("limits repeated probes without sharing a budget across routes or sources", async () => {
    await app.close();
    app = createInferenceGatewayApp({ config: buildConfig({ FEDERIS_INFERENCE_GATEWAY_PROBE_RATE_LIMIT_MAX: 1 }) });
    expect((await app.inject({ url: "/health/live" })).statusCode).toBe(200);
    const blocked = await app.inject({ url: "/health/live" });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();
    expect((await app.inject({ url: "/health/live", remoteAddress: "192.0.2.10" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/health/ready" })).statusCode).not.toBe(429);
  });

  it("returns a deterministic grounded response in mock mode", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question:
          "Summarize drone activity in the western corridor and recommended next step.",
        requestedModel: "federis-secure-mini",
        user: {
          id: "analyst_l2_india",
          displayName: "Anaya Sharma",
          role: "ANALYST_L2",
          region: "IN",
          assignedRegions: ["IN"],
          department: "Air Surveillance Directorate",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini"]
        },
        retrieval: {
          query: "Summarize drone activity",
          documents: [
            {
              id: "doc_in_drone_001",
              title: "Drone Activity Report - Western Air Corridor",
              body: "Between 02:10 and 02:40 IST, three low-altitude drone signatures were observed near the western training corridor.",
              region: "IN",
              classification: "SECRET",
              department: "Air Surveillance Directorate",
              sourceType: "INTELLIGENCE_NOTE",
              createdAt: "2026-04-18T06:30:00.000Z",
              tags: ["drone"],
              reliabilityScore: 0.92
            }
          ],
          citations: [
            {
              documentId: "doc_in_drone_001",
              title: "Drone Activity Report - Western Air Corridor",
              excerpt:
                "Between 02:10 and 02:40 IST, three low-altitude drone signatures were observed near the western training corridor.",
              region: "IN",
              classification: "SECRET",
              score: 0.91
            }
          ],
          reasoning: ["Retrieved 1 grounded document."],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.91
        }
      }
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.provider).toBe("inference-gateway-mock");
    expect(body.answer).toContain("Grounded assessment:");
  });

  it("proxies to the vLLM upstream in OpenAI-compatible mode", async () => {
    await app.close();
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai"
      }),
      fetcher: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "Grounded answer from vLLM."
                  }
                }
              ],
              usage: {
                completion_tokens: 42
              }
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json"
              }
            }
          )
      )
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Provide Pacific ISR governance review.",
        requestedModel: "federis-strategic-review",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-strategic-review"]
        },
        retrieval: {
          query: "Pacific ISR governance review",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["US"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.provider).toBe("vllm-compatible-gateway");
    expect(body.answer).toBe("Grounded answer from vLLM.");
  });

  it("streams real per-token SSE chunks from the vLLM upstream when stream:true, bypassing the Redis queue", async () => {
    await app.close();
    const fetcher = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          const sseLine = (delta: string) =>
            `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`;
          controller.enqueue(encoder.encode(sseLine("Grounded ")));
          controller.enqueue(encoder.encode(sseLine("answer ")));
          controller.enqueue(encoder.encode(sseLine("from vLLM.")));
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { completion_tokens: 3 } })}\n\n`)
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        }
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    app = createInferenceGatewayApp({
      config: buildConfig({
        // Redis queue mode is production's default — streaming must still
        // bypass it entirely, since a request/result key-value handoff has
        // no per-token channel. Using redis mode here (with an in-memory
        // backend) proves the stream branch is taken before the queue
        // dispatch, not just that "direct" mode happens to work.
        FEDERIS_INFERENCE_QUEUE_MODE: "redis",
        FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai"
      }),
      queueBackend: new InMemoryInferenceQueueBackend(),
      fetcher
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Provide Pacific ISR governance review.",
        requestedModel: "federis-strategic-review",
        stream: true,
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-strategic-review"]
        },
        retrieval: {
          query: "Pacific ISR governance review",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["US"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    const events = response.body
      .split("\n\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5).trim()) as { type: string; [key: string]: unknown });

    const tokenEvents = events.filter((e) => e.type === "token");
    expect(tokenEvents.map((e) => e.token).join("")).toBe("Grounded answer from vLLM.");
    const doneEvent = events.find((e) => e.type === "done") as { type: "done"; result: { answer: string; provider: string } } | undefined;
    expect(doneEvent?.result.answer).toBe("Grounded answer from vLLM.");
    expect(doneEvent?.result.provider).toBe("vllm-compatible-gateway");
  });

  it("falls back to the buffered call instead of an error chunk when a stream:true request fails before any token is sent", async () => {
    // Regression: production hit exactly this — an upstream that behaves
    // fine for a plain (non-streaming) POST but rejects/mishandles
    // stream:true (e.g. a different response shape, a network hiccup on
    // the first byte) turned a working chat message into a hard error the
    // moment streaming shipped. Since no token had reached the caller yet,
    // there's nothing to retract — falling back to the exact same
    // proven-working buffered call the caller would have gotten before
    // streaming existed is strictly better than surfacing a streaming-
    // specific failure for a request that could still be served.
    await app.close();
    let callCount = 0;
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const body = init?.body ? (JSON.parse(init.body as string) as { stream?: boolean }) : {};
      if (body.stream) {
        // First (streaming) attempt fails outright.
        return new Response("Bad Gateway", { status: 502 });
      }
      // Fallback (buffered) attempt succeeds normally.
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "Fallback answer from vLLM." } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_QUEUE_MODE: "redis",
        FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai"
      }),
      queueBackend: new InMemoryInferenceQueueBackend(),
      fetcher
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Provide Pacific ISR governance review.",
        requestedModel: "federis-strategic-review",
        stream: true,
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-strategic-review"]
        },
        retrieval: {
          query: "Pacific ISR governance review",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["US"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(response.statusCode).toBe(200);
    const events = response.body
      .split("\n\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5).trim()) as { type: string; [key: string]: unknown });

    expect(events.some((e) => e.type === "error")).toBe(false);
    const doneEvent = events.find((e) => e.type === "done") as { type: "done"; result: { answer: string } } | undefined;
    expect(doneEvent?.result.answer).toBe("Fallback answer from vLLM.");
    expect(callCount).toBe(2); // one failed streaming attempt, one successful buffered fallback
  });

  it("does not mangle a fully-qualified provider URL (e.g. Azure AI Foundry) when the model router is enabled with no explicit instances configured", async () => {
    // Regression test: FEDERIS_INFERENCE_MODEL_ROUTER_ENABLED defaults to true.
    // With no FEDERIS_INFERENCE_MODEL_INSTANCES configured, a prior version
    // synthesized a single "default" instance from
    // `new URL(FEDERIS_INFERENCE_GATEWAY_VLLM_URL).origin`, stripping the path
    // and query string, then appending a hardcoded `/v1/chat/completions`
    // suffix — breaking any provider URL that already carries its own path
    // (Azure AI Foundry's `.../openai/deployments/<id>/chat/completions?api-version=...`).
    await app.close();
    const azureStyleUrl =
      "https://eastus.api.cognitive.microsoft.com/openai/deployments/kimi-k2-7-code/chat/completions?api-version=2024-10-21";
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "Hello from Kimi." } }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );

    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai",
        FEDERIS_INFERENCE_GATEWAY_VLLM_URL: azureStyleUrl,
        // Matches the real ConfigMap: the deployed default model is the same
        // one being routed here, so the (now-removed) synthetic instance's
        // modelId would have matched and actually been selected.
        FEDERIS_INFERENCE_GATEWAY_DEFAULT_MODEL: "kimi-k2-7-code",
        FEDERIS_INFERENCE_MODEL_ROUTER_ENABLED: true,
        FEDERIS_INFERENCE_MODEL_INSTANCES: []
      }),
      catalog: {
        catalogVersion: "azure-foundry-test",
        updatedAt: "2026-07-25T00:00:00.000Z",
        models: [
          {
            id: "federis-azure-foundry-kimi",
            displayName: "Kimi K2.7 Code via Azure AI Foundry",
            status: "APPROVED",
            runtimeTarget: "vllm",
            providerModelId: "kimi-k2-7-code",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "PUBLIC",
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-07-25T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "hello",
        requestedModel: "federis-azure-foundry-kimi",
        user: {
          id: "employee_1",
          displayName: "Test User",
          role: "ANALYST_L2",
          region: "GLOBAL",
          assignedRegions: ["IN"],
          department: "General",
          clearance: "PUBLIC",
          allowedModels: ["federis-azure-foundry-kimi"]
        },
        retrieval: {
          query: "hello",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(fetcher).toHaveBeenCalledWith(azureStyleUrl, expect.any(Object));
    const body = response.json();
    expect(body.provider).toBe("vllm-compatible-gateway");
    expect(body.answer).toBe("Hello from Kimi.");
  });

  it("routes vLLM calls to the approved model-specific upstream when configured", async () => {
    await app.close();
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "Grounded answer from TinyLlama."
                }
              }
            ]
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json"
            }
          }
        )
    );

    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai",
        FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS: {
          "tinyllama-1.1b-chat":
            "http://vllm-tinyllama.inference-services.svc.cluster.local:8000/v1/chat/completions"
        }
      }),
      catalog: {
        catalogVersion: "secondary-vllm-test",
        updatedAt: "2026-07-06T00:00:00.000Z",
        models: [
          {
            id: "federis-fast-open-weight",
            displayName: "TinyLlama 1.1B Chat",
            status: "APPROVED",
            runtimeTarget: "vllm",
            providerModelId: "tinyllama-1.1b-chat",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "SECRET",
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-07-06T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Summarize governed runtime routing.",
        requestedModel: "federis-fast-open-weight",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-fast-open-weight"]
        },
        retrieval: {
          query: "governed runtime routing",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(fetcher).toHaveBeenCalledWith(
      "http://vllm-tinyllama.inference-services.svc.cluster.local:8000/v1/chat/completions",
      expect.any(Object)
    );
  });

  it("prefers a model's own endpointUrl (dynamic, admin-editable) over the static VLLM_MODEL_URLS map", async () => {
    // This is what makes a newly admin-added model routable immediately —
    // no ConfigMap edit or gateway redeploy — via syncModelCatalogToInferenceGateway
    // pushing the live catalog (with endpointUrl set) to /v1/catalog/reload.
    await app.close();
    const dynamicUrl = "https://example-ai.services.ai.azure.com/v1/chat/completions";
    const staleStaticUrl =
      "http://vllm-tinyllama.inference-services.svc.cluster.local:8000/v1/chat/completions";
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "Grounded answer from Phi-4." } }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );

    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai",
        // Deliberately configured with a DIFFERENT (stale) static entry for
        // this same providerModelId, to prove endpointUrl wins over it.
        FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS: {
          "phi-4": staleStaticUrl
        }
      }),
      catalog: {
        catalogVersion: "dynamic-endpoint-url-test",
        updatedAt: "2026-08-24T00:00:00.000Z",
        models: [
          {
            id: "federis-azure-foundry-phi4",
            displayName: "Phi-4 via Azure AI Foundry",
            status: "APPROVED",
            runtimeTarget: "vllm",
            providerModelId: "phi-4",
            endpointUrl: dynamicUrl,
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "PUBLIC",
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-08-24T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Summarize dynamic catalog routing.",
        requestedModel: "federis-azure-foundry-phi4",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-azure-foundry-phi4"]
        },
        retrieval: {
          query: "dynamic catalog routing",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(fetcher).toHaveBeenCalledWith(dynamicUrl, expect.any(Object));
  });

  it("routes an Ollama model to its own OpenAI-compatible endpoint, the same way as vLLM", async () => {
    await app.close();
    const ollamaUrl = "http://localhost:11434/v1";
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: "Answer from Ollama." } }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
    );
    app = createInferenceGatewayApp({
      config: buildConfig({ FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai" }),
      catalog: {
        catalogVersion: "ollama-runtime-test",
        updatedAt: "2026-10-02T00:00:00.000Z",
        models: [
          {
            id: "federis-gemma4-e2b",
            displayName: "Gemma 4 E2B on Ollama",
            status: "APPROVED",
            runtimeTarget: "ollama",
            providerModelId: "gemma4:e2b",
            endpointUrl: ollamaUrl,
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "PUBLIC",
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-10-02T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher
    });
    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "hello",
        requestedModel: "federis-gemma4-e2b",
        user: {
          id: "employee_1",
          displayName: "Test User",
          role: "ANALYST_L2",
          region: "GLOBAL",
          assignedRegions: ["IN"],
          department: "General",
          clearance: "PUBLIC",
          allowedModels: ["federis-gemma4-e2b"]
        },
        retrieval: { query: "hello", documents: [], citations: [], reasoning: [], searchedRegions: ["IN"], excludedDocumentIds: [], evidenceScore: 0 }
      }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ provider: "vllm-compatible-gateway", answer: "Answer from Ollama." });
    expect(String((fetcher.mock.calls[0] as unknown[])[0])).toContain("http://localhost:11434/v1");
  });

  it.each([
    { runtimeTarget: "ollama", mode: "triton_http", endpointUrl: "http://localhost:11434/v1", expectedUrl: "http://localhost:11434/v1/chat/completions" },
    { runtimeTarget: "vllm", mode: "nvidia_nim", endpointUrl: "http://vllm-model.inference-services:8000/v1", expectedUrl: "http://vllm-model.inference-services:8000/v1/chat/completions" },
    { runtimeTarget: "nvidia_nim", mode: "vllm_openai", endpointUrl: "http://nim-llama.inference-services:8000/v1", expectedUrl: "http://nim-llama.inference-services:8000/v1/chat/completions" },
    { runtimeTarget: "ray_serve", mode: "vllm_openai", endpointUrl: "http://ray-serve.ai-factory:8000/generate", expectedUrl: "http://ray-serve.ai-factory:8000/generate" }
  ] as const)("routes a $runtimeTarget model with its own endpoint whatever the gateway mode ($mode)", async ({ runtimeTarget, mode, endpointUrl, expectedUrl }) => {
    await app.close();
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: "Answer." } }], answer: "Answer." }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
    );
    app = createInferenceGatewayApp({
      config: buildConfig({ FEDERIS_INFERENCE_GATEWAY_MODE: mode }),
      catalog: {
        catalogVersion: "per-model-endpoint-test",
        updatedAt: "2026-10-05T00:00:00.000Z",
        models: [
          {
            id: "federis-per-model",
            displayName: "Per-model endpoint",
            status: "APPROVED",
            runtimeTarget,
            providerModelId: "provider-model",
            endpointUrl,
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "PUBLIC",
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-10-05T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher
    });
    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "hello",
        requestedModel: "federis-per-model",
        user: {
          id: "employee_1",
          displayName: "Test User",
          role: "ANALYST_L2",
          region: "GLOBAL",
          assignedRegions: ["IN"],
          department: "General",
          clearance: "PUBLIC",
          allowedModels: ["federis-per-model"]
        },
        retrieval: { query: "hello", documents: [], citations: [], reasoning: [], searchedRegions: ["IN"], excludedDocumentIds: [], evidenceScore: 0 }
      }
    });
    expect(response.statusCode).toBe(200);
    expect(String((fetcher.mock.calls[0] as unknown[])[0])).toBe(expectedUrl);
  });

  // external_openai was a valid catalog runtimeTarget (settable via the
  // admin console's Register Model "External API Wrapper" option, and via
  // the Model Factory deploy flow's own "External API Wrapper" option)
  // with NO corresponding case in buildInferenceProcessor at all — any such
  // model would unconditionally hit the fallthrough
  // "targets X, but gateway mode is Y" error at inference time, regardless
  // of gateway mode. This locks in the fix: routed the same way as vllm
  // (generic OpenAI-compatible chat-completions), but keyed off the
  // model's own endpointUrl rather than requiring
  // FEDERIS_INFERENCE_GATEWAY_MODE to match a shared gateway-wide base URL.
  it("proxies approved external_openai models (e.g. Azure AI Foundry) directly to their own endpointUrl regardless of gateway mode", async () => {
    await app.close();
    const azureFoundryUrl = "https://example-ai.services.ai.azure.com/openai/v1/chat/completions";
    const fetcher = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "Paris is the capital of France." } }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );

    app = createInferenceGatewayApp({
      // Deliberately vllm_openai (production's actual mode) — proves this
      // doesn't depend on a matching gateway mode the way vllm/triton/
      // ray_serve above do; external_openai carries its own full endpoint.
      config: buildConfig({ FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai" }),
      catalog: {
        catalogVersion: "external-openai-test",
        updatedAt: "2026-08-31T00:00:00.000Z",
        models: [
          {
            id: "federis-azure-foundry-grok",
            displayName: "Grok 4.3 via Azure AI Foundry",
            status: "APPROVED",
            runtimeTarget: "external_openai",
            providerModelId: "grok-4.3",
            endpointUrl: azureFoundryUrl,
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "PUBLIC",
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-08-31T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "What is the capital of France?",
        requestedModel: "federis-azure-foundry-grok",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-azure-foundry-grok"]
        },
        retrieval: {
          query: "capital of france",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.5
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(fetcher).toHaveBeenCalledWith(azureFoundryUrl, expect.any(Object));
    const [, requestInit] = fetcher.mock.calls[0]!;
    const body = JSON.parse((requestInit as { body: string }).body);
    expect(body.model).toBe("grok-4.3");
  });

  it("fails clearly, instead of a silent mock/empty answer, when an external_openai model has no endpointUrl configured", async () => {
    await app.close();
    app = createInferenceGatewayApp({
      config: buildConfig({ FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai" }),
      catalog: {
        catalogVersion: "external-openai-missing-endpoint-test",
        updatedAt: "2026-08-31T00:00:00.000Z",
        models: [
          {
            id: "federis-misconfigured-external",
            displayName: "Misconfigured External Wrapper",
            status: "APPROVED",
            runtimeTarget: "external_openai",
            providerModelId: "some-model",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "PUBLIC",
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-08-31T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher: vi.fn()
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Anything.",
        requestedModel: "federis-misconfigured-external",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-misconfigured-external"]
        },
        retrieval: {
          query: "anything",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.5
        }
      }
    });

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
  });

  // external_anthropic: a Claude model reached through Anthropic's own
  // Messages API (e.g. an Azure AI Foundry "Models from Partners and
  // Community" serverless Claude deployment) — genuinely different
  // request/response shape and auth header from external_openai's OpenAI-
  // compatible upstream, so this locks in that the right request actually
  // goes out: Anthropic's {model, max_tokens, messages} body, an
  // `x-api-key` header (never Bearer or Azure's `api-key`), and a required
  // `anthropic-version` header — and that a {content: [{type, text}]}
  // response is parsed correctly.
  it("proxies approved external_anthropic models to Anthropic's own Messages API shape, not OpenAI's", async () => {
    await app.close();
    const claudeFoundryUrl = "https://claude-sonnet-5.eastus.models.ai.azure.com/v1/messages";
    const fetcher = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(
      async () =>
        new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Paris is the capital of France." }],
            usage: { input_tokens: 42, output_tokens: 8 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );

    app = createInferenceGatewayApp({
      config: buildConfig({ FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai" }),
      catalog: {
        catalogVersion: "external-anthropic-test",
        updatedAt: "2026-09-04T00:00:00.000Z",
        models: [
          {
            id: "federis-azure-claude-sonnet-5",
            displayName: "Claude Sonnet 5 via Azure AI Foundry",
            status: "APPROVED",
            runtimeTarget: "external_anthropic",
            providerModelId: "claude-sonnet-5",
            endpointUrl: claudeFoundryUrl,
            apiKey: "test-anthropic-key",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "PUBLIC",
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-09-04T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "What is the capital of France?",
        requestedModel: "federis-azure-claude-sonnet-5",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-azure-claude-sonnet-5"]
        },
        retrieval: {
          query: "capital of france",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.5
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(fetcher).toHaveBeenCalledWith(claudeFoundryUrl, expect.any(Object));
    const [, requestInit] = fetcher.mock.calls[0]!;
    const headers = (requestInit as { headers: Record<string, string> }).headers;
    // The distinguishing behavior this whole adapter exists for: Anthropic
    // auth is x-api-key + anthropic-version, never Bearer or api-key.
    expect(headers["x-api-key"]).toBe("test-anthropic-key");
    expect(headers["anthropic-version"]).toBeTruthy();
    expect(headers["authorization"]).toBeUndefined();
    expect(headers["api-key"]).toBeUndefined();
    const body = JSON.parse((requestInit as { body: string }).body);
    expect(body.model).toBe("claude-sonnet-5");
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(Array.isArray(body.messages)).toBe(true);
    const payload = JSON.parse(response.payload) as { answer?: string };
    expect(payload.answer).toContain("Paris");
  });

  it("fails clearly, not with an OpenAI-shape parse error, when an Anthropic upstream returns an error body", async () => {
    await app.close();
    const claudeFoundryUrl = "https://claude-sonnet-5.eastus.models.ai.azure.com/v1/messages";
    const fetcher = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(
      async () =>
        new Response(
          JSON.stringify({
            type: "error",
            error: { type: "authentication_error", message: "invalid x-api-key" }
          }),
          { status: 401, headers: { "content-type": "application/json" } }
        )
    );

    app = createInferenceGatewayApp({
      config: buildConfig({ FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai" }),
      catalog: {
        catalogVersion: "external-anthropic-error-test",
        updatedAt: "2026-09-04T00:00:00.000Z",
        models: [
          {
            id: "federis-azure-claude-sonnet-5",
            displayName: "Claude Sonnet 5 via Azure AI Foundry",
            status: "APPROVED",
            runtimeTarget: "external_anthropic",
            providerModelId: "claude-sonnet-5",
            endpointUrl: claudeFoundryUrl,
            apiKey: "wrong-key",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "PUBLIC",
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-09-04T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Anything.",
        requestedModel: "federis-azure-claude-sonnet-5",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-azure-claude-sonnet-5"]
        },
        retrieval: {
          query: "anything",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.5
        }
      }
    });

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.payload).toContain("invalid x-api-key");
  });

  it("proxies approved Triton models to the Triton HTTP upstream via a real Triton v2 /infer request", async () => {
    await app.close();
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_MODE: "triton_http",
        // A bare shared-server base URL (the pre-existing shared poll-mode
        // StatefulSet's real shape) — no per-model endpointUrl on the
        // catalog record below, so tritonUrlForModel falls back to this and
        // builds the real /v2/models/<name>/infer path itself.
        FEDERIS_INFERENCE_GATEWAY_TRITON_URL: "http://triton.inference-services.svc.cluster.local:8000"
      }),
      catalog: {
        catalogVersion: "triton-test",
        updatedAt: "2026-05-28T00:00:00.000Z",
        models: [
          {
            id: "federis-triton-secure",
            displayName: "Federis Triton Secure",
            status: "APPROVED",
            runtimeTarget: "triton",
            providerModelId: "federis-triton-secure",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "SECRET",
            approvedBy: "Runtime Tests",
            approvedAt: "2026-05-28T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher: vi.fn(
        async (url: string | URL | Request, init?: RequestInit) => {
          // Real Triton v2 /infer URL — the static base URL above, with the
          // model name and /infer built onto it, not the model's bare base
          // resource URL and not the pre-fix flat-body target.
          expect(String(url)).toBe(
            "http://triton.inference-services.svc.cluster.local:8000/v2/models/federis-triton-secure/infer"
          );
          const body = JSON.parse(String(init?.body)) as {
            model_name?: unknown;
            inputs?: Array<{ name: string; datatype: string; data: unknown[] }>;
            outputs?: unknown;
          };
          // Real Triton v2 request shape — no model_name field at all (the
          // model is already selected by the URL path); a real tensor-typed
          // `inputs` array instead of a flat body.
          expect(body.model_name).toBeUndefined();
          const textInput = body.inputs?.find((t) => t.name === "text_input");
          expect(textInput?.datatype).toBe("BYTES");
          expect(typeof textInput?.data[0]).toBe("string");
          expect(body.outputs).toEqual([{ name: "text_output" }]);

          // Real Triton v2 response shape (outputs tensor array), not the
          // flat { text_output } shape — proves the existing response
          // parser (parseTextOutput) already tolerates this correctly.
          return new Response(
            JSON.stringify({
              model_name: "federis-triton-secure",
              model_version: "1",
              outputs: [{ name: "text_output", shape: [1], datatype: "BYTES", data: ["Grounded answer from Triton."] }]
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json"
              }
            }
          );
        }
      ) as typeof fetch
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Provide governed Triton answer.",
        requestedModel: "federis-triton-secure",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-triton-secure"]
        },
        retrieval: {
          query: "Triton answer",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().provider).toBe("triton-gateway");
    expect(response.json().answer).toBe("Grounded answer from Triton.");
  });

  it("routes a per-model Triton deployment to its OWN endpointUrl, not the static gateway-wide config, and never requires that config to be set", async () => {
    await app.close();
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_MODE: "triton_http"
        // Deliberately no FEDERIS_INFERENCE_GATEWAY_TRITON_URL — a real
        // per-model dynamic deploy (TritonModelDeploymentProvider) never
        // needs it, the same relationship vLLM's own per-model endpointUrl
        // path already has with FEDERIS_INFERENCE_GATEWAY_VLLM_URL.
      }),
      catalog: {
        catalogVersion: "triton-per-model-test",
        updatedAt: "2026-05-28T00:00:00.000Z",
        models: [
          {
            id: "federis-qwen2-vl",
            displayName: "Federis Qwen2 VL",
            status: "APPROVED",
            runtimeTarget: "triton",
            providerModelId: "Qwen/Qwen2-VL-7B-Instruct",
            // Set by TritonModelDeploymentProvider.deployTritonModel at
            // real deploy time — a per-model resource URL, not a
            // ready-to-POST /infer URL.
            endpointUrl: "http://triton-model-federis-qwen2-vl.inference-services.svc.cluster.local:8000/v2/models/federis-qwen2-vl",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "SECRET",
            approvedBy: "Runtime Tests",
            approvedAt: "2026-05-28T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher: vi.fn(async (url: string | URL | Request) => {
        expect(String(url)).toBe(
          "http://triton-model-federis-qwen2-vl.inference-services.svc.cluster.local:8000/v2/models/federis-qwen2-vl/infer"
        );
        return new Response(
          JSON.stringify({ outputs: [{ name: "text_output", data: ["Per-model Triton answer."] }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Provide governed Triton answer.",
        requestedModel: "federis-qwen2-vl",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-qwen2-vl"]
        },
        retrieval: {
          query: "Triton answer",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().answer).toBe("Per-model Triton answer.");
  });

  it("routes a per-model Triton deployment even when the gateway's own mode is vllm_openai (the real production setting)", async () => {
    // Real, confirmed-live bug this covers: this platform's actual deployed
    // gateway runs FEDERIS_INFERENCE_GATEWAY_MODE=vllm_openai (its primary,
    // static-config runtime), and the triton branch used to hard-require
    // that config also equal "triton_http" — meaning a genuine per-model
    // Triton deploy (Model Factory "Pull & Deploy") was unreachable unless
    // the whole gateway were reconfigured to triton_http, which would in
    // turn break every vllm-targeted model instead. A per-model endpointUrl
    // must be authoritative on its own, the same way it already is for
    // external_openai/external_anthropic above.
    await app.close();
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai"
        // Deliberately no FEDERIS_INFERENCE_GATEWAY_TRITON_URL — a real
        // per-model dynamic deploy never needs it.
      }),
      catalog: {
        catalogVersion: "triton-under-vllm-mode-test",
        updatedAt: "2026-09-25T00:00:00.000Z",
        models: [
          {
            id: "federis-llama-3-2-instruct-1b",
            displayName: "Federis Llama 3.2 1B Instruct",
            status: "APPROVED",
            runtimeTarget: "triton",
            providerModelId: "meta-llama/Llama-3.2-1B-Instruct",
            endpointUrl: "http://triton-model-federis-llama-3-2-instruct-1b.inference-services.svc.cluster.local:8000/v2/models/federis-llama-3-2-instruct-1b",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "SECRET",
            approvedBy: "Runtime Tests",
            approvedAt: "2026-09-25T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher: vi.fn(async (url: string | URL | Request) => {
        expect(String(url)).toBe(
          "http://triton-model-federis-llama-3-2-instruct-1b.inference-services.svc.cluster.local:8000/v2/models/federis-llama-3-2-instruct-1b/infer"
        );
        return new Response(
          JSON.stringify({ outputs: [{ name: "text_output", data: ["hello from the deployed model."] }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "hello",
        requestedModel: "federis-llama-3-2-instruct-1b",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-llama-3-2-instruct-1b"]
        },
        retrieval: {
          query: "hello",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().answer).toBe("hello from the deployed model.");
  });

  it("proxies approved Ray Serve models to the Ray Serve upstream", async () => {
    await app.close();
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_MODE: "ray_serve",
        FEDERIS_INFERENCE_GATEWAY_RAY_SERVE_URL:
          "http://ray-serve.inference-services.svc.cluster.local/federis/generate"
      }),
      catalog: {
        catalogVersion: "ray-test",
        updatedAt: "2026-05-28T00:00:00.000Z",
        models: [
          {
            id: "federis-ray-secure",
            displayName: "Federis Ray Secure",
            status: "APPROVED",
            runtimeTarget: "ray_serve",
            providerModelId: "federis-ray-secure",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "SECRET",
            approvedBy: "Runtime Tests",
            approvedAt: "2026-05-28T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher: vi.fn(
        async (_url: string | URL | Request, init?: RequestInit) => {
          expect(JSON.parse(String(init?.body)).model).toBe(
            "federis-ray-secure"
          );

          return new Response(
            JSON.stringify({ answer: "Grounded answer from Ray Serve." }),
            {
              status: 200,
              headers: {
                "content-type": "application/json"
              }
            }
          );
        }
      ) as typeof fetch
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Provide governed Ray Serve answer.",
        requestedModel: "federis-ray-secure",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-ray-secure"]
        },
        retrieval: {
          query: "Ray answer",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().provider).toBe("ray-serve-gateway");
    expect(response.json().answer).toBe("Grounded answer from Ray Serve.");
  });

  it("rejects requests for models that are not approved in the catalog", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Run long context synthesis.",
        requestedModel: "federis-long-context-experimental",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-long-context-experimental"]
        },
        retrieval: {
          query: "Run long context synthesis",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["US"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error).toContain(
      "not in the approved Federis AI model catalog"
    );
  });

  it("reloads the approved model catalog without restarting the gateway", async () => {
    const deniedBeforeReload = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Run governed model review.",
        requestedModel: "federis-mlflow-approved",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-mlflow-approved"]
        },
        retrieval: {
          query: "Run governed model review",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    const reloadResponse = await app.inject({
      method: "POST",
      url: "/v1/catalog/reload",
      payload: {
        catalog: {
          catalogVersion: "mlflow-test",
          updatedAt: "2026-05-10T00:00:00.000Z",
          models: [
            {
              id: "federis-mlflow-approved",
              displayName: "Federis MLflow Approved",
              status: "APPROVED",
              runtimeTarget: "mock",
              providerModelId: "federis-mlflow-approved",
              tensorParallelSize: 1,
              pipelineParallelSize: 1,
              minClearance: "SECRET",
              approvedBy: "MLflow Governance",
              approvedAt: "2026-05-10T00:00:00.000Z",
              accessScope: "RESTRICTED",
              notes: ["Reloaded from MLflow-backed catalog."]
            }
          ]
        }
      }
    });

    const allowedAfterReload = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Run governed model review.",
        requestedModel: "federis-mlflow-approved",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-mlflow-approved"]
        },
        retrieval: {
          query: "Run governed model review",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.72
        }
      }
    });

    expect(deniedBeforeReload.statusCode).toBe(403);
    expect(reloadResponse.statusCode).toBe(200);
    expect(reloadResponse.json().catalogVersion).toBe("mlflow-test");
    expect(allowedAfterReload.statusCode).toBe(200);
  });

  it("requires bearer authentication when gateway auth is enabled", async () => {
    await app.close();
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_AUTH_MODE: "bearer",
        FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: "gateway-secret"
      })
    });

    const blocked = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Summarize drone activity in the western corridor.",
        requestedModel: "federis-secure-mini",
        user: {
          id: "analyst_l2_india",
          displayName: "Anaya Sharma",
          role: "ANALYST_L2",
          region: "IN",
          assignedRegions: ["IN"],
          department: "Air Surveillance Directorate",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini"]
        },
        retrieval: {
          query: "Summarize drone activity",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.25
        }
      }
    });
    const allowed = await app.inject({
      method: "GET",
      url: "/v1/catalog",
      headers: {
        authorization: "Bearer gateway-secret"
      }
    });

    expect(blocked.statusCode).toBe(401);
    expect(allowed.statusCode).toBe(200);
  });

  it("supports queued execution with an in-memory worker backend", async () => {
    await app.close();
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_ROLE: "hybrid",
        FEDERIS_INFERENCE_QUEUE_MODE: "redis",
        FEDERIS_INFERENCE_QUEUE_REDIS_URL: "redis://in-memory.local:6379"
      }),
      queueBackend: new InMemoryInferenceQueueBackend()
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Summarize drone activity in the western corridor.",
        requestedModel: "federis-secure-mini",
        user: {
          id: "analyst_l2_india",
          displayName: "Anaya Sharma",
          role: "ANALYST_L2",
          region: "IN",
          assignedRegions: ["IN"],
          department: "Air Surveillance Directorate",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini"]
        },
        retrieval: {
          query: "Summarize drone activity",
          documents: [
            {
              id: "doc_in_drone_001",
              title: "Drone Activity Report - Western Air Corridor",
              body: "Between 02:10 and 02:40 IST, three low-altitude drone signatures were observed near the western training corridor.",
              region: "IN",
              classification: "SECRET",
              department: "Air Surveillance Directorate",
              sourceType: "INTELLIGENCE_NOTE",
              createdAt: "2026-04-18T06:30:00.000Z",
              tags: ["drone"],
              reliabilityScore: 0.92
            }
          ],
          citations: [
            {
              documentId: "doc_in_drone_001",
              title: "Drone Activity Report - Western Air Corridor",
              excerpt:
                "Between 02:10 and 02:40 IST, three low-altitude drone signatures were observed near the western training corridor.",
              region: "IN",
              classification: "SECRET",
              score: 0.91
            }
          ],
          reasoning: ["Retrieved 1 grounded document."],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.91
        }
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().provider).toBe("inference-gateway-mock");
  });

  it("propagates a real upstream 429 through the queue path instead of masking it as a 200 degraded answer", async () => {
    // Regression: the worker used to convert EVERY upstream failure (rate
    // limit included) into a schema-valid "degraded" answer stored with a
    // 200-shaped result — apps/api's ResilientInferenceProvider retry loop
    // never even saw a failure in this path, so a real Azure/Foundry 429
    // was invisible to the client that most needed to react to it.
    await app.close();
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "retry-after": "5" }
        })
    );
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_ROLE: "hybrid",
        FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai",
        FEDERIS_INFERENCE_QUEUE_MODE: "redis",
        FEDERIS_INFERENCE_QUEUE_REDIS_URL: "redis://in-memory.local:6379"
      }),
      queueBackend: new InMemoryInferenceQueueBackend(),
      catalog: {
        catalogVersion: "rate-limit-propagation-test",
        updatedAt: "2026-08-31T00:00:00.000Z",
        models: [
          {
            id: "federis-throttled-model",
            displayName: "Throttled External Model",
            status: "APPROVED",
            runtimeTarget: "external_openai",
            providerModelId: "kimi-k2-7-code",
            endpointUrl: "https://example-ai.services.ai.azure.com/openai/deployments/kimi-k2-7-code/chat/completions",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "PUBLIC",
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-08-31T00:00:00.000Z",
            accessScope: "RESTRICTED",
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "What is the capital of France?",
        requestedModel: "federis-throttled-model",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          region: "GLOBAL",
          assignedRegions: ["IN", "US"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: ["federis-throttled-model"]
        },
        retrieval: {
          query: "capital of france",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.5
        }
      }
    });

    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after-ms"]).toBe("5000");
    expect(response.json().errorStatus).toBe(429);
  });

  it("exposes Prometheus metrics for gateway operations", async () => {
    await app.inject({
      method: "POST",
      url: "/v1/generate",
      payload: {
        question: "Summarize drone activity in the western corridor.",
        requestedModel: "federis-secure-mini",
        user: {
          id: "analyst_l2_india",
          displayName: "Anaya Sharma",
          role: "ANALYST_L2",
          region: "IN",
          assignedRegions: ["IN"],
          department: "Air Surveillance Directorate",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini"]
        },
        retrieval: {
          query: "Summarize drone activity",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.25
        }
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/metrics"
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.body).toContain(
      "federis_inference_gateway_requests_total 1"
    );
    expect(response.body).toContain("federis_inference_gateway_queue_depth");
  });

  // Story 006 — alert on unauthenticated internal access to the vLLM inference pool
  it("blocks and alerts when an unauthenticated request arrives from an internal IP in bearer mode", async () => {
    await app.close();
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_AUTH_MODE: "bearer",
        FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: "gateway-secret"
      })
    });

    // Fastify inject uses 127.0.0.1 as remoteAddress — an internal/loopback IP.
    // No Authorization header is set, so the onRequest hook must fire the alert.
    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      headers: {
        "x-forwarded-for": "10.0.1.42"
      },
      payload: {
        question: "Test unauthenticated internal access.",
        requestedModel: "federis-secure-mini",
        user: {
          id: "analyst_l2_india",
          displayName: "Anaya Sharma",
          role: "ANALYST_L2",
          region: "IN",
          assignedRegions: ["IN"],
          department: "Air Surveillance Directorate",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini"]
        },
        retrieval: {
          query: "Test",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.1
        }
      }
    });

    expect(response.statusCode).toBe(401);
    const body = response.json();
    expect(body.error).toBe("unauthenticated_internal_access");
    expect(body.message).toContain("workload identity tokens");
  });

  it("increments the security_alerts_total metric when an unauthenticated internal request is blocked", async () => {
    await app.close();
    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_AUTH_MODE: "bearer",
        FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: "gateway-secret"
      })
    });

    // Trigger two unauthenticated requests from an internal IP.
    await app.inject({
      method: "POST",
      url: "/v1/generate",
      headers: { "x-forwarded-for": "192.168.1.10" },
      payload: {}
    });
    await app.inject({
      method: "POST",
      url: "/v1/generate",
      headers: { "x-forwarded-for": "172.16.0.5" },
      payload: {}
    });

    const metricsResponse = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer gateway-secret" }
    });

    expect(metricsResponse.statusCode).toBe(200);
    expect(metricsResponse.body).toContain(
      "federis_inference_gateway_security_alerts_total 2"
    );
  });

  it("does not fire the security alert in auth_mode=disabled (local-demo)", async () => {
    // app is already created with auth_mode=disabled in beforeEach.
    // An unauthenticated request from an internal IP should pass through normally.
    const response = await app.inject({
      method: "POST",
      url: "/v1/generate",
      headers: { "x-forwarded-for": "10.0.0.1" },
      payload: {
        question: "Summarize drone activity in the western corridor.",
        requestedModel: "federis-secure-mini",
        user: {
          id: "analyst_l2_india",
          displayName: "Anaya Sharma",
          role: "ANALYST_L2",
          region: "IN",
          assignedRegions: ["IN"],
          department: "Air Surveillance Directorate",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini"]
        },
        retrieval: {
          query: "Summarize drone activity",
          documents: [],
          citations: [],
          reasoning: [],
          searchedRegions: ["IN"],
          excludedDocumentIds: [],
          evidenceScore: 0.25
        }
      }
    });

    // Should not be blocked — alert is suppressed in disabled mode.
    expect(response.statusCode).toBe(200);
  });

});

// Authoritative catalog mode (catalog-sync.ts): every replica pulls
// federis-api's /internal/inference-gateway/model-catalog itself. Replaces
// the former worker→gateway /v1/catalog poll — no gateway-to-gateway sync.
describe("authoritative catalog source", () => {
  const SOURCE_URL =
    "http://federis-api.federis-system.svc.cluster.local:4000/internal/inference-gateway/model-catalog";
  const model = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    displayName: id,
    status: "APPROVED" as const,
    runtimeTarget: "mock" as const,
    providerModelId: id,
    tensorParallelSize: 1,
    pipelineParallelSize: 1,
    minClearance: "PUBLIC" as const,
    approvedBy: "Federis Runtime Tests",
    approvedAt: "2026-09-25T00:00:00.000Z",
    accessScope: "RESTRICTED" as const,
    notes: [],
    mrmf: testMrmf(),
    ...extra
  });
  const catalogOf = (...models: ReturnType<typeof model>[]) => ({
    catalogVersion: "authoritative-test",
    updatedAt: "2026-09-25T00:00:00.000Z",
    models
  });
  const bootstrap = catalogOf(model("federis-static-only"));
  const generatePayload = (requestedModel: string) => ({
    question: "Summarize drone activity.",
    requestedModel,
    user: {
      id: "analyst_l2_india",
      displayName: "Anaya Sharma",
      role: "ANALYST_L2",
      region: "IN",
      assignedRegions: ["IN"],
      department: "Air Surveillance Directorate",
      clearance: "SECRET",
      allowedModels: [requestedModel]
    },
    retrieval: {
      query: "Summarize drone activity",
      documents: [],
      citations: [],
      excludedDocumentIds: [],
      evidenceScore: 0.25,
      reasoning: [],
      searchedRegions: ["IN"]
    }
  });
  const sourceResponse = (revision: number, catalog: unknown, status = 200) =>
    new Response(status === 304 ? null : JSON.stringify({ revision, catalog }), {
      status,
      headers: { "content-type": "application/json", etag: `"${revision}"` }
    });

  let app: ReturnType<typeof createInferenceGatewayApp> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const build = (
    fetcher: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
    overrides: Partial<InferenceGatewayConfig> = {}
  ) =>
    createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_AUTH_MODE: "bearer",
        FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: "gateway-secret",
        FEDERIS_INFERENCE_GATEWAY_CATALOG_SOURCE_URL: SOURCE_URL,
        FEDERIS_INFERENCE_GATEWAY_CATALOG_POLL_INTERVAL_MS: 60_000,
        FEDERIS_INFERENCE_GATEWAY_CATALOG_MAX_AGE_MS: 60_000,
        ...overrides
      }),
      catalog: bootstrap,
      fetcher: fetcher as typeof fetch
    });
  const auth = { authorization: "Bearer gateway-secret" };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("a restarted replica pulls the live catalog itself at startup — no push needed", async () => {
    const fetcher = vi.fn(async () => sourceResponse(7, catalogOf(model("federis-live-model"))));
    app = build(fetcher);
    await settle();

    const [calledUrl, calledInit] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(calledUrl)).toBe(SOURCE_URL);
    expect((calledInit.headers as Record<string, string>).authorization).toBe("Bearer gateway-secret");

    const live = await app.inject({ method: "POST", url: "/v1/generate", headers: auth, payload: generatePayload("federis-live-model") });
    expect(live.statusCode).toBe(200);
    // Bootstrap (revision 0) is never served once a live revision exists.
    const staticOnly = await app.inject({ method: "POST", url: "/v1/generate", headers: auth, payload: generatePayload("federis-static-only") });
    expect(staticOnly.statusCode).toBe(403);
  });

  it("the same pull runs on worker-role replicas (role-agnostic)", async () => {
    const fetcher = vi.fn(async () => sourceResponse(3, catalogOf(model("federis-live-model"))));
    app = build(fetcher, { FEDERIS_INFERENCE_GATEWAY_ROLE: "worker" });
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(1);
    const live = await app.inject({ method: "GET", url: "/health/live", headers: auth });
    expect(live.json().catalog).toMatchObject({ source: "authoritative", state: "live", revision: 3 });
  });

  it("is not ready and answers 503 (not 403) until the first successful pull", async () => {
    const fetcher = vi.fn(async () => new Response("unavailable", { status: 503 }));
    app = build(fetcher);
    await settle();

    const ready = await app.inject({ method: "GET", url: "/health/ready", headers: auth });
    expect(ready.statusCode).toBe(503);
    expect(ready.json().reason).toBe("catalog_unavailable");
    const generate = await app.inject({ method: "POST", url: "/v1/generate", headers: auth, payload: generatePayload("federis-static-only") });
    expect(generate.statusCode).toBe(503);
    const embed = await app.inject({ method: "POST", url: "/v1/embeddings", headers: auth, payload: { requestedModel: "federis-static-only", input: ["x"] } });
    expect(embed.statusCode).toBe(503);
  });

  it("a push is only a trigger: the body is ignored and the replica re-pulls", async () => {
    let revision = 1;
    let catalog = catalogOf(model("federis-live-model"));
    const fetcher = vi.fn(async () => sourceResponse(revision, catalog));
    app = build(fetcher);
    await settle();

    revision = 2;
    catalog = catalogOf(model("federis-live-model"), model("federis-added-model"));
    const reload = await app.inject({
      method: "POST",
      url: "/v1/catalog/reload",
      headers: auth,
      // A forged/stale body must have no effect in authoritative mode.
      payload: { catalog: catalogOf(model("federis-forged-model")) }
    });
    expect(reload.statusCode).toBe(200);
    expect(reload.json()).toMatchObject({ outcome: "installed", revision: 2, modelCount: 2 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const forged = await app.inject({ method: "POST", url: "/v1/generate", headers: auth, payload: generatePayload("federis-forged-model") });
    expect(forged.statusCode).toBe(403);
    const added = await app.inject({ method: "POST", url: "/v1/generate", headers: auth, payload: generatePayload("federis-added-model") });
    expect(added.statusCode).toBe(200);
  });

  it("GET /v1/catalog never returns upstream credentials", async () => {
    const fetcher = vi.fn(async () =>
      sourceResponse(4, catalogOf(model("federis-keyed-model", { apiKey: "sk-upstream-secret" })))
    );
    app = build(fetcher);
    await settle();
    const response = await app.inject({ method: "GET", url: "/v1/catalog", headers: auth });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("sk-upstream-secret");
    expect(response.json().models[0].id).toBe("federis-keyed-model");
  });
});

describe("POST /v1/embeddings", () => {
  let app: ReturnType<typeof createInferenceGatewayApp>;

  afterEach(async () => {
    await app.close();
  });

  const embedCatalog = {
    catalogVersion: "embeddings-test",
    updatedAt: "2026-09-15T00:00:00.000Z",
    models: [
      {
        id: "federis-bge-embed",
        displayName: "BGE Large Embeddings",
        status: "APPROVED" as const,
        runtimeTarget: "vllm" as const,
        task: "embed" as const,
        providerModelId: "BAAI/bge-large-en-v1.5",
        endpointUrl: "http://model-factory-federis-bge-embed.inference-services.svc.cluster.local:8000/v1",
        tensorParallelSize: 1,
        pipelineParallelSize: 1,
        minClearance: "PUBLIC" as const,
        approvedBy: "Federis Runtime Tests",
        approvedAt: "2026-09-15T00:00:00.000Z",
        accessScope: "RESTRICTED" as const,
        notes: [],
        mrmf: testMrmf()
      },
      {
        id: "federis-strategic-review",
        displayName: "Federis Strategic Review",
        status: "APPROVED" as const,
        runtimeTarget: "vllm" as const,
        providerModelId: "mistralai/Mistral-7B-Instruct-v0.3",
        tensorParallelSize: 1,
        pipelineParallelSize: 1,
        minClearance: "PUBLIC" as const,
        approvedBy: "Federis Runtime Tests",
        approvedAt: "2026-09-15T00:00:00.000Z",
        accessScope: "RESTRICTED" as const,
        notes: [],
        mrmf: testMrmf()
      }
    ]
  };

  it("posts to the model's endpointUrl + /embeddings and returns the vectors", async () => {
    const fetcher = vi.fn(async (url: string | URL) => {
      expect(String(url)).toBe(
        "http://model-factory-federis-bge-embed.inference-services.svc.cluster.local:8000/v1/embeddings"
      );
      return new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
          usage: { prompt_tokens: 4, total_tokens: 4 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    app = createInferenceGatewayApp({
      config: buildConfig({ FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai" }),
      catalog: embedCatalog,
      fetcher: fetcher as unknown as typeof fetch
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/embeddings",
      payload: { requestedModel: "federis-bge-embed", input: "hello world" }
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.provider).toBe("vllm-compatible-gateway-embeddings");
    expect(body.data).toEqual([{ index: 0, embedding: [0.1, 0.2, 0.3] }]);
    expect(body.usage).toEqual({ promptTokens: 4, totalTokens: 4 });
  });

  it("rejects a chat/completion model (task=generate) with a clear error", async () => {
    const fetcher = vi.fn();
    app = createInferenceGatewayApp({
      config: buildConfig({ FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai" }),
      catalog: embedCatalog,
      fetcher: fetcher as unknown as typeof fetch
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/embeddings",
      payload: { requestedModel: "federis-strategic-review", input: "hello world" }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/not an embedding model/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects an unapproved model the same way /v1/generate does", async () => {
    app = createInferenceGatewayApp({
      config: buildConfig({ FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai" }),
      catalog: embedCatalog,
      fetcher: vi.fn() as unknown as typeof fetch
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/embeddings",
      payload: { requestedModel: "not-in-catalog", input: "hello world" }
    });

    expect(response.statusCode).toBe(403);
  });

  it("sends an external_openai embedding model's own apiKey as an api-key header, not the shared gateway Bearer key", async () => {
    // Real gap this covers: Azure AI Foundry/Azure OpenAI (e.g.
    // text-embedding-3-small) 401s on `Authorization: Bearer <key>` for a
    // raw resource key — it requires the literal `api-key` header. Before
    // this fix, callVllmEmbedding only ever sent the shared gateway-wide
    // key as Bearer, so any external_openai embedding target with its own
    // apiKey would fail to authenticate regardless of what was configured.
    const fetcher = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const headers = init!.headers as Record<string, string>;
      expect(headers["api-key"]).toBe("azure-embed-key");
      expect(headers["authorization"]).toBeUndefined();
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.4, 0.5] }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    app = createInferenceGatewayApp({
      config: buildConfig({
        FEDERIS_INFERENCE_GATEWAY_MODE: "vllm_openai",
        FEDERIS_INFERENCE_GATEWAY_API_KEY: "shared-gateway-key"
      }),
      catalog: {
        catalogVersion: "embeddings-external-openai-test",
        updatedAt: "2026-09-25T00:00:00.000Z",
        models: [
          {
            id: "federis-azure-embed-3-small",
            displayName: "Azure text-embedding-3-small",
            status: "APPROVED" as const,
            runtimeTarget: "external_openai" as const,
            task: "embed" as const,
            providerModelId: "text-embedding-3-small",
            endpointUrl: "https://example-ai.openai.azure.com/openai/v1/embeddings",
            apiKey: "azure-embed-key",
            tensorParallelSize: 1,
            pipelineParallelSize: 1,
            minClearance: "PUBLIC" as const,
            approvedBy: "Federis Runtime Tests",
            approvedAt: "2026-09-25T00:00:00.000Z",
            accessScope: "RESTRICTED" as const,
            notes: [],
            mrmf: testMrmf()
          }
        ]
      },
      fetcher: fetcher as unknown as typeof fetch
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/embeddings",
      payload: { requestedModel: "federis-azure-embed-3-small", input: "hello world" }
    });

    expect(response.statusCode).toBe(200);
    expect(fetcher).toHaveBeenCalled();
  });
});
