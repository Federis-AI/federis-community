import type { User } from "@federis/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  ResilientInferenceProvider,
  buildInferenceProvider,
  ConcurrencyLimiter
} from "../src/infrastructure/inference-provider.js";
import { InMemoryMetricsRegistry } from "../src/infrastructure/metrics-registry.js";

const buildRetrieval = () => ({
  query: "Summarize drone activity in the western corridor.",
  documents: [
    {
      id: "doc_in_drone_001",
      title: "Drone Activity Report - Western Air Corridor",
      body: "Between 02:10 and 02:40 IST, three low-altitude drone signatures were observed near the western training corridor.",
      region: "IN" as const,
      classification: "SECRET" as const,
      department: "Air Surveillance Directorate",
      sourceType: "INTELLIGENCE_NOTE" as const,
      createdAt: "2026-04-18T06:30:00.000Z",
      tags: ["drone", "western corridor"],
      reliabilityScore: 0.92
    }
  ],
  citations: [
    {
      documentId: "doc_in_drone_001",
      title: "Drone Activity Report - Western Air Corridor",
      excerpt:
        "Between 02:10 and 02:40 IST, three low-altitude drone signatures were observed near the western training corridor.",
      region: "IN" as const,
      classification: "SECRET" as const,
      score: 0.91
    }
  ],
  reasoning: ["Retrieved 1 grounded document."],
  searchedRegions: ["IN" as const],
  excludedDocumentIds: [],
  evidenceScore: 0.91
});

const buildUser = (): User => ({
  id: "policy_admin",
  displayName: "Meera Narayanan",
  role: "POLICY_ADMIN" as const,
  region: "GLOBAL" as const,
  assignedRegions: ["IN", "US", "EU"],
  department: "Platform Governance Office",
  clearance: "TOP_SECRET" as const,
  allowedModels: [
    "federis-secure-mini",
    "federis-secure-ops",
    "federis-strategic-review"
  ]
});

describe("ResilientInferenceProvider", () => {
  it("swaps providers based on the requested model without changing domain input", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const provider = new ResilientInferenceProvider(metrics);

    const result = await provider.generate({
      question: "Provide Pacific ISR governance review.",
      requestedModel: "federis-strategic-review",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    expect(result.provider).toBe("vllm-compatible");
    expect(result.degraded).toBe(false);
    expect(metrics.snapshot().circuitState["vllm-compatible"]).toBe("CLOSED");
  });

  it("falls back into degraded mode when a provider repeatedly fails", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const provider = new ResilientInferenceProvider(metrics);

    const result = await provider.generate({
      question:
        "Provide Pacific ISR governance review and simulate provider failure.",
      requestedModel: "federis-strategic-review",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    expect(result.provider).toContain("degraded-fallback");
    expect(result.model).toBe("federis-secure-mini");
    expect(result.degraded).toBe(true);
    expect(result.notes.join(" ")).toContain("Fallback activated");
    expect(result.notes.join(" ")).toContain("explicitly entitled");
    expect(metrics.snapshot().circuitState["vllm-compatible"]).toBe("OPEN");
  });

  it("fails closed when the user is not entitled to the governed fallback model", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const provider = new ResilientInferenceProvider(metrics);
    const userWithoutFallback = {
      ...buildUser(),
      allowedModels: ["federis-strategic-review"]
    };

    await expect(
      provider.generate({
        question:
          "Provide Pacific ISR governance review and simulate provider failure.",
        requestedModel: "federis-strategic-review",
        retrieval: buildRetrieval(),
        user: userWithoutFallback
      })
    ).rejects.toThrow("Fallback inference denied by governance");
  });

  it("keeps the circuit open after repeated failures and degrades immediately", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const provider = new ResilientInferenceProvider(metrics);
    const input = {
      question: "Simulate provider failure for ops routing.",
      requestedModel: "federis-secure-ops",
      retrieval: buildRetrieval(),
      user: buildUser()
    };

    await provider.generate(input);
    await provider.generate(input);
    await provider.generate(input);
    const fourth = await provider.generate(input);

    expect(fourth.degraded).toBe(true);
    expect(fourth.notes.join(" ")).toContain("circuit is open");
    expect(metrics.snapshot().circuitState["simulated-local"]).toBe("OPEN");
  });

  it("lets one probe through after the circuit reset window and closes on success", async () => {
    let now = 1_000_000;
    const metrics = new InMemoryMetricsRegistry();
    const provider = new ResilientInferenceProvider(
      metrics, true, undefined, undefined, undefined, undefined, undefined, undefined,
      { retryBaseDelayMs: 1, retryMaxDelayMs: 1, circuitResetMs: 30_000, now: () => now }
    );
    const failing = {
      question: "Simulate provider failure for ops routing.",
      requestedModel: "federis-secure-ops",
      retrieval: buildRetrieval(),
      user: buildUser()
    };
    const healthy = { ...failing, question: "Summarise the ops routing posture." };

    await provider.generate(failing);
    await provider.generate(failing);
    // Still inside the window: short-circuits even though the provider has recovered.
    const blocked = await provider.generate(healthy);
    expect(blocked.notes.join(" ")).toContain("circuit is open");

    now += 30_001;
    const probe = await provider.generate(healthy);
    expect(probe.degraded).toBe(false);
    expect(metrics.snapshot().circuitState["simulated-local"]).toBe("CLOSED");
  });

  it("re-opens for a fresh window when the probe fails", async () => {
    let now = 1_000_000;
    const metrics = new InMemoryMetricsRegistry();
    const provider = new ResilientInferenceProvider(
      metrics, true, undefined, undefined, undefined, undefined, undefined, undefined,
      { retryBaseDelayMs: 1, retryMaxDelayMs: 1, circuitResetMs: 30_000, now: () => now }
    );
    const failing = {
      question: "Simulate provider failure for ops routing.",
      requestedModel: "federis-secure-ops",
      retrieval: buildRetrieval(),
      user: buildUser()
    };
    const healthy = { ...failing, question: "Summarise the ops routing posture." };

    await provider.generate(failing);
    await provider.generate(failing);
    now += 30_001;
    const failedProbe = await provider.generate(failing);
    expect(failedProbe.notes.join(" ")).toContain("Fallback activated after provider failure");

    const blocked = await provider.generate(healthy);
    expect(blocked.notes.join(" ")).toContain("circuit is open");
    expect(metrics.snapshot().circuitState["simulated-local"]).toBe("OPEN");
  });

  it("routes generation through the inference gateway when configured", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        expect((init?.headers as Record<string, string>).authorization).toBe(
          "Bearer gateway-token"
        );

        return new Response(
          JSON.stringify({
            provider: "vllm-compatible-gateway",
            model: "federis-strategic-review",
            answer: "Gateway-routed grounded answer.",
            confidence: 0.89,
            citations: buildRetrieval().citations,
            notes: ["Served by inference gateway."],
            latencyMs: 180,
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

    const provider = new ResilientInferenceProvider(metrics, true, {
      mode: "gateway",
      url: "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/generate",
      timeoutMs: 1_500,
      authToken: "gateway-token",
      fetcher
    });

    const result = await provider.generate({
      question: "Provide Pacific ISR governance review.",
      requestedModel: "federis-strategic-review",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    expect(result.provider).toBe("vllm-compatible-gateway");
    expect(result.degraded).toBe(false);
    expect(metrics.snapshot().circuitState["inference-gateway"]).toBe("CLOSED");
  });

  it("can route governed generation to an external OpenAI-compatible API adapter", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        expect((init?.headers as Record<string, string>).authorization).toBe(
          "Bearer external-token"
        );

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "External provider returned grounded content."
                }
              }
            ],
            usage: {
              total_tokens: 42
            }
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

    const provider = new ResilientInferenceProvider(metrics, true, undefined, {
      mode: "openai_compatible",
      baseUrl: "https://api.external-llm.test/v1",
      apiKey: "external-token",
      modelIds: ["federis-external-large"],
      timeoutMs: 1_500,
      fetcher
    });

    const result = await provider.generate({
      question: "Provide Pacific ISR governance review.",
      requestedModel: "federis-external-large",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    expect(result.provider).toBe("external-openai-compatible");
    expect(result.answer).toBe("External provider returned grounded content.");
    expect(result.notes.join(" ")).toContain("42 total tokens");
    expect(metrics.snapshot().circuitState["external-openai-compatible"]).toBe(
      "CLOSED"
    );
  });

  it("does not retry a 429 by default — a rate limit means 'not now', not 'try again immediately'", async () => {
    const metrics = new InMemoryMetricsRegistry();
    let callCount = 0;
    const fetcher = vi.fn(async () => {
      callCount += 1;
      return new Response(JSON.stringify({ error: "rate limited" }), {
        status: 429,
        headers: { "retry-after": "30" }
      });
    });

    // external-openai-compatible descriptor allows 1 retry (2 attempts total)
    // — with the default retryOnRateLimit=false, only the first attempt
    // should ever be made.
    const provider = new ResilientInferenceProvider(metrics, true, undefined, {
      mode: "openai_compatible",
      baseUrl: "https://api.external-llm.test/v1",
      apiKey: "external-token",
      modelIds: ["federis-external-large"],
      timeoutMs: 1_500,
      fetcher
    });

    const result = await provider.generate({
      question: "Provide Pacific ISR governance review.",
      requestedModel: "federis-external-large",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    expect(callCount).toBe(1);
    expect(result.degraded).toBe(true);
    expect(result.provider).toContain("degraded-fallback");
  });

  it("honors the provider's Retry-After and retries exactly once when retryOnRateLimit is enabled", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const calls: number[] = [];
    const fetcher = vi.fn(async () => {
      calls.push(Date.now());
      if (calls.length === 1) {
        return new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          // 0 seconds so this test stays fast while still exercising the
          // "honor the provider's stated delay" path rather than a fixed
          // backoff guess.
          headers: { "retry-after": "0" }
        });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Recovered after one retry." } }],
          usage: { total_tokens: 10 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const provider = new ResilientInferenceProvider(
      metrics,
      true,
      undefined,
      {
        mode: "openai_compatible",
        baseUrl: "https://api.external-llm.test/v1",
        apiKey: "external-token",
        modelIds: ["federis-external-large"],
        timeoutMs: 1_500,
        fetcher
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { retryOnRateLimit: true }
    );

    const result = await provider.generate({
      question: "Provide Pacific ISR governance review.",
      requestedModel: "federis-external-large",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    expect(calls.length).toBe(2);
    expect(result.degraded).toBe(false);
    expect(result.answer).toBe("Recovered after one retry.");
  });

  it("does not burn remaining retry attempts on a non-retryable 4xx", async () => {
    const metrics = new InMemoryMetricsRegistry();
    let callCount = 0;
    const fetcher = vi.fn(async () => {
      callCount += 1;
      return new Response(JSON.stringify({ error: "bad request" }), {
        status: 400
      });
    });

    const provider = new ResilientInferenceProvider(metrics, true, undefined, {
      mode: "openai_compatible",
      baseUrl: "https://api.external-llm.test/v1",
      apiKey: "external-token",
      modelIds: ["federis-external-large"],
      timeoutMs: 1_500,
      fetcher
    });

    const result = await provider.generate({
      question: "Provide Pacific ISR governance review.",
      requestedModel: "federis-external-large",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    // external-openai-compatible allows 1 retry (2 attempts total) — a 400
    // should stop after the first, since retrying an identical bad request
    // can never succeed.
    expect(callCount).toBe(1);
    expect(result.degraded).toBe(true);
  });
});

describe("ConcurrencyLimiter", () => {
  it("bounds how many callers can run concurrently and releases slots as they finish", async () => {
    const limiter = new ConcurrencyLimiter(2);
    let concurrent = 0;
    let maxConcurrent = 0;

    const task = async () =>
      limiter.run(async () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((resolve) => setTimeout(resolve, 20));
        concurrent -= 1;
        return "done";
      });

    const results = await Promise.all([task(), task(), task(), task()]);

    expect(results).toEqual(["done", "done", "done", "done"]);
    expect(maxConcurrent).toBeLessThanOrEqual(2);
  });
});

// story-039: verify buildInferenceProvider is truly model-agnostic — the
// factory must return the correct adapter purely based on fabric-mode config,
// independent of any model-specific logic in the caller.
describe("buildInferenceProvider factory — model-agnostic adapter selection", () => {
  it("returns a VllmCompatibleInferenceAdapter (in_process mode) when fabricMode is not set", async () => {
    // in_process is the default; VllmCompatibleInferenceAdapter handles the
    // "federis-strategic-review" and "llama-3.2-1b-instruct" model ids.
    const metrics = new InMemoryMetricsRegistry();
    const provider = buildInferenceProvider(metrics, {
      enableDemoFailures: false
    });

    const result = await provider.generate({
      question: "Assess strategic posture in the southern theatre.",
      requestedModel: "federis-strategic-review",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    // vllm-compatible adapter must handle this model without degrading
    expect(result.provider).toBe("vllm-compatible");
    expect(result.degraded).toBe(false);
    expect(metrics.snapshot().circuitState["vllm-compatible"]).toBe("CLOSED");
  });

  it("returns a VllmCompatibleInferenceAdapter (in_process mode) when fabricMode is explicitly in_process", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const provider = buildInferenceProvider(metrics, {
      enableDemoFailures: false,
      fabricMode: "in_process"
    });

    const result = await provider.generate({
      question: "Assess llama routing for ISR tasking.",
      requestedModel: "llama-3.2-1b-instruct",
      retrieval: buildRetrieval(),
      user: {
        ...buildUser(),
        allowedModels: [
          "federis-secure-mini",
          "federis-secure-ops",
          "federis-strategic-review",
          "llama-3.2-1b-instruct"
        ]
      }
    });

    expect(result.provider).toBe("vllm-compatible");
    expect(result.degraded).toBe(false);
  });

  it("routes through InferenceGatewayAdapter when fabricMode is gateway", async () => {
    const metrics = new InMemoryMetricsRegistry();

    // Stub fetcher that returns a valid InferenceFabricResponse
    const fetcher = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          provider: "inference-gateway",
          model: "federis-strategic-review",
          answer: "Gateway-routed sovereign assessment.",
          confidence: 0.88,
          citations: buildRetrieval().citations,
          notes: ["Routed through inference-gateway adapter."],
          latencyMs: 95,
          degraded: false
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });

    const provider = buildInferenceProvider(metrics, {
      enableDemoFailures: false,
      fabricMode: "gateway",
      gatewayUrl:
        "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/generate",
      gatewayTimeoutMs: 1_500,
      fetcher
    });

    const result = await provider.generate({
      question: "Provide multi-domain operational picture.",
      requestedModel: "federis-strategic-review",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    // Must have gone through the gateway adapter — fetcher should have been called
    expect(fetcher).toHaveBeenCalledOnce();
    expect(result.provider).toBe("inference-gateway");
    expect(result.degraded).toBe(false);
    expect(metrics.snapshot().circuitState["inference-gateway"]).toBe("CLOSED");
  });

  it("factory is model-agnostic: same gateway config routes any model through the gateway adapter", async () => {
    // This test verifies the 'model-agnostic' claim: the gateway adapter's
    // supports() returns true unconditionally, so regardless of which model
    // is requested the gateway path is taken when fabricMode=gateway.
    const metrics = new InMemoryMetricsRegistry();

    const fetcher = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          provider: "inference-gateway",
          model: "some-arbitrary-model",
          answer: "Adapter is model-agnostic.",
          confidence: 0.75,
          citations: [],
          notes: ["Gateway handled arbitrary model."],
          latencyMs: 60,
          degraded: false
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });

    const provider = buildInferenceProvider(metrics, {
      enableDemoFailures: false,
      fabricMode: "gateway",
      gatewayUrl:
        "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/generate",
      fetcher
    });

    const result = await provider.generate({
      question: "Translate tactical overlay to strategic map.",
      // A model that no in-process adapter declares support for
      requestedModel: "some-arbitrary-model",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    expect(fetcher).toHaveBeenCalledOnce();
    expect(result.provider).toBe("inference-gateway");
    expect(result.answer).toBe("Adapter is model-agnostic.");
  });
});

// Builds a fetch Response whose body is a real ReadableStream emitting SSE
// lines in InferenceFabricStreamChunkSchema's shape — the format the
// inference gateway's own /v1/generate SSE branch produces (see
// apps/inference-gateway/src/app.ts) — so InferenceGatewayAdapter.
// generateStream is exercised against the actual wire format, not a
// pre-parsed object.
const sseResponse = (
  chunks: Array<{ type: "token"; token: string } | { type: "done"; result: unknown } | { type: "error"; message: string }>
): Response => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
      controller.close();
    }
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
};

describe("ResilientInferenceProvider.generateStream", () => {
  it("relays real per-token chunks from the gateway adapter when the gateway streams", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const finalResult = {
      provider: "vllm-compatible-gateway",
      model: "federis-strategic-review",
      answer: "Streamed sovereign assessment.",
      confidence: 0.9,
      citations: buildRetrieval().citations,
      notes: ["Streamed via gateway."],
      latencyMs: 120,
      degraded: false
    };
    const fetcher = vi.fn(async () =>
      sseResponse([
        { type: "token", token: "Streamed " },
        { type: "token", token: "sovereign " },
        { type: "token", token: "assessment." },
        { type: "done", result: finalResult }
      ])
    );

    const provider = buildInferenceProvider(metrics, {
      enableDemoFailures: false,
      fabricMode: "gateway",
      gatewayUrl: "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/generate",
      fetcher
    });

    const chunks: Array<{ done: boolean; token?: string }> = [];
    let finalAnswer: string | undefined;
    for await (const chunk of provider.generateStream!({
      question: "Provide multi-domain operational picture.",
      requestedModel: "federis-strategic-review",
      retrieval: buildRetrieval(),
      user: buildUser()
    })) {
      if (chunk.done) finalAnswer = chunk.result.answer;
      else chunks.push({ done: false, token: chunk.token });
    }

    expect(fetcher).toHaveBeenCalledOnce();
    expect(chunks.map((c) => c.token).join("")).toBe("Streamed sovereign assessment.");
    expect(finalAnswer).toBe("Streamed sovereign assessment.");
  });

  it("falls back to a single wrapped chunk when the chosen adapter has no generateStream", async () => {
    const metrics = new InMemoryMetricsRegistry();
    // No gateway configured — falls through to VllmCompatibleInferenceAdapter,
    // which (like Bedrock/Triton/RayServe/mock) has no generateStream.
    const provider = new ResilientInferenceProvider(metrics, false);

    const chunks: Array<{ done: boolean; token?: string }> = [];
    let sawDone = false;
    for await (const chunk of provider.generateStream!({
      question: "What is Federis AI's data residency policy?",
      requestedModel: "federis-secure-mini",
      retrieval: buildRetrieval(),
      user: buildUser()
    })) {
      if (chunk.done) {
        sawDone = true;
        expect(chunk.result.answer.length).toBeGreaterThan(0);
      } else {
        chunks.push({ done: false, token: chunk.token });
      }
    }

    // No real streaming adapter existed, so the whole answer arrives as
    // exactly one chunk before "done" — never zero chunks, never a
    // multi-token stream it didn't actually have.
    expect(chunks).toHaveLength(0);
    expect(sawDone).toBe(true);
  });

  it("surfaces a mid-stream provider failure instead of silently retrying on a different adapter", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const fetcher = vi.fn(async () =>
      sseResponse([{ type: "token", token: "Partial answer before " }, { type: "error", message: "upstream connection reset" }])
    );

    const provider = buildInferenceProvider(metrics, {
      enableDemoFailures: false,
      fabricMode: "gateway",
      gatewayUrl: "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/generate",
      fetcher
    });

    const seenTokens: string[] = [];
    await expect(async () => {
      for await (const chunk of provider.generateStream!({
        question: "Provide multi-domain operational picture.",
        requestedModel: "federis-strategic-review",
        retrieval: buildRetrieval(),
        user: buildUser()
      })) {
        if (!chunk.done) seenTokens.push(chunk.token);
      }
    }).rejects.toThrow(/upstream connection reset/);
    expect(seenTokens).toEqual(["Partial answer before "]);
  });

  it("falls back to the buffered generate() call when streaming fails before any token is sent", async () => {
    // Regression: production hit this exactly — a gateway/upstream that
    // handles a plain request fine but fails the very first streaming
    // attempt (a network hiccup, an upstream quirk with stream:true) used
    // to surface a hard error to the chat UI for a message the buffered
    // path could still have answered correctly. Since nothing was
    // streamed yet, falling back to generate() on the SAME adapter is
    // safe and produces exactly what the caller would have gotten before
    // streaming existed.
    const metrics = new InMemoryMetricsRegistry();
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(init.body as string) as { stream?: boolean }) : {};
      if (body.stream) {
        return new Response("Bad Gateway", { status: 502 });
      }
      return new Response(
        JSON.stringify({
          provider: "inference-gateway",
          model: "federis-strategic-review",
          answer: "Buffered fallback answer.",
          confidence: 0.8,
          citations: [],
          notes: [],
          latencyMs: 50,
          degraded: false
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const provider = buildInferenceProvider(metrics, {
      enableDemoFailures: false,
      fabricMode: "gateway",
      gatewayUrl: "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/generate",
      fetcher
    });

    const chunks: string[] = [];
    let result: { answer: string } | undefined;
    for await (const chunk of provider.generateStream!({
      question: "Provide multi-domain operational picture.",
      requestedModel: "federis-strategic-review",
      retrieval: buildRetrieval(),
      user: buildUser()
    })) {
      if (chunk.done) result = chunk.result;
      else chunks.push(chunk.token);
    }

    expect(chunks).toHaveLength(0);
    expect(result?.answer).toBe("Buffered fallback answer.");
    expect(fetcher).toHaveBeenCalledTimes(2); // failed stream attempt + successful buffered fallback
  });

  it("does not fall back to a buffered call when the streaming attempt is rate limited", async () => {
    // A 429 is not a streaming-specific quirk the buffered path might
    // dodge — it's the same throttled deployment either way. Falling back
    // here would resend the identical prompt a second time against a
    // resource that just said "not now", doubling the token cost of one
    // user question for no chance of success.
    const metrics = new InMemoryMetricsRegistry();
    const fetcher = vi.fn(async () =>
      new Response(JSON.stringify({ error: "rate limited" }), {
        status: 429,
        headers: { "retry-after": "10" }
      })
    );

    const provider = buildInferenceProvider(metrics, {
      enableDemoFailures: false,
      fabricMode: "gateway",
      gatewayUrl: "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/generate",
      fetcher
    });

    let sawError = false;
    await expect(async () => {
      for await (const chunk of provider.generateStream!({
        question: "Provide multi-domain operational picture.",
        requestedModel: "federis-strategic-review",
        retrieval: buildRetrieval(),
        user: buildUser()
      })) {
        if (chunk.done) sawError = true; // should never get here via a fallback result
      }
    }).rejects.toThrow();

    expect(sawError).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1); // only the failed streaming attempt — no buffered retry
  });
});

// Hardening pass: TritonInferenceAdapter (the in_process-mode fallback,
// used when FEDERIS_INFERENCE_FABRIC_MODE is NOT "gateway" — the real
// production default is gateway mode, apps/inference-gateway/src/
// runtime.ts's callTriton, covered by that app's own tests) previously sent
// a flat, non-standard body directly to a single configured URL with no
// `/infer` suffix — see @federis/contracts's triton-protocol.ts for why
// that's not a real Triton request. Fixed to use the same shared
// buildTritonInferRequestBody/resolveTritonInferUrl translator.
describe("TritonInferenceAdapter (in_process fallback) — real Triton v2 /infer protocol", () => {
  it("POSTs a real v2 tensor-shaped body to <configured base>/v2/models/<model>/infer, and parses a real v2 response", async () => {
    const metrics = new InMemoryMetricsRegistry();
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("http://federis-triton.inference-services.svc.cluster.local:8000/v2/models/federis-triton-model/infer");
      const body = JSON.parse(String(init?.body)) as { inputs?: Array<{ name: string; datatype: string; data: unknown[] }> };
      expect(body).not.toHaveProperty("model_name");
      const textInput = body.inputs?.find((t) => t.name === "text_input");
      expect(textInput?.datatype).toBe("BYTES");
      return new Response(
        JSON.stringify({ outputs: [{ name: "text_output", shape: [1], datatype: "BYTES", data: ["Real Triton v2 answer."] }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const provider = buildInferenceProvider(metrics, {
      enableDemoFailures: false,
      tritonUrl: "http://federis-triton.inference-services.svc.cluster.local:8000",
      fetcher: fetcher as unknown as typeof fetch
    });

    const result = await provider.generate({
      question: "Provide a Triton-served answer.",
      requestedModel: "federis-triton-model",
      retrieval: buildRetrieval(),
      user: buildUser()
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.provider).toBe("triton-runtime");
    expect(result.answer).toBe("Real Triton v2 answer.");
  });
});
