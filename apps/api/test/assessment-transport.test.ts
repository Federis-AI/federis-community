import { describe, expect, it, vi } from "vitest";

import {
  EndpointTransport,
  PlatformInferenceTransport,
  TransientTransportError,
  type TransportRequest
} from "../src/infrastructure/assessment/assessment-transport.js";

// How the assessment reaches the model under test: the platform's inference
// path for a deployed catalog model, or a staging endpoint called directly.

const request = (): TransportRequest => ({
  prompt: "Is this claim true?",
  responseSchema: {
    type: "object",
    properties: { verdict: { type: "string" } }
  },
  maxTokens: 800,
  signal: new AbortController().signal
});

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });

const openAiModel = {
  id: "federis-gpt",
  providerModelId: "gpt-5-mini",
  runtimeTarget: "external_openai",
  apiKey: "k-1"
} as const;

describe("EndpointTransport (OpenAI-compatible)", () => {
  it("posts the served model name, a structured-output schema and the reply budget to the chat-completions URL", async () => {
    const fetcher = vi.fn(async () =>
      json({ choices: [{ message: { content: '{"verdict":"TRUE"}' } }] })
    );
    const answer = await new EndpointTransport(
      openAiModel,
      "https://staging.test/v1/",
      1_000,
      fetcher as never
    ).complete(request());

    expect(answer).toBe('{"verdict":"TRUE"}');
    const [url, init] = fetcher.mock.calls[0]! as unknown as [
      string,
      RequestInit
    ];
    expect(url).toBe("https://staging.test/v1/chat/completions");
    expect((init.headers as Record<string, string>)["api-key"]).toBe("k-1");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      model: "federis-gpt",
      temperature: 0,
      max_tokens: 800
    });
    expect(body.response_format.json_schema.schema).toEqual(
      request().responseSchema
    );
  });

  it("drops a parameter the provider rejects by name and retries once", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        json(
          {
            error: { param: "response_format", code: "unsupported_parameter" }
          },
          400
        )
      )
      .mockResolvedValueOnce(
        json({ choices: [{ message: { content: "ok" } }] })
      );
    await new EndpointTransport(
      openAiModel,
      "https://staging.test/v1/chat/completions",
      1_000,
      fetcher
    ).complete(request());
    expect(
      JSON.parse(fetcher.mock.calls[1]![1].body).response_format
    ).toBeUndefined();
  });

  it("fails on an empty answer, naming the completion budget, instead of scoring it", async () => {
    const fetcher = vi.fn(async () =>
      json({ choices: [{ message: { content: "  " } }] })
    );
    await expect(
      new EndpointTransport(
        openAiModel,
        "https://staging.test/v1",
        1_000,
        fetcher as never
      ).complete(request())
    ).rejects.toThrow(
      /empty answer.*FEDERIS_ASSESSMENT_MAX_COMPLETION_TOKENS/u
    );
  });

  it("reports rate limiting as transient with the provider's retry-after", async () => {
    const fetcher = vi.fn(async () => json({}, 429, { "retry-after": "2" }));
    const failure = await new EndpointTransport(
      openAiModel,
      "https://staging.test/v1",
      1_000,
      fetcher as never
    )
      .complete(request())
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TransientTransportError);
    expect((failure as TransientTransportError).retryAfterMs).toBe(2_000);
  });

  it("reports an authorisation failure as permanent", async () => {
    const fetcher = vi.fn(async () => json({}, 401));
    const failure = await new EndpointTransport(
      openAiModel,
      "https://staging.test/v1",
      1_000,
      fetcher as never
    )
      .complete(request())
      .catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(TransientTransportError);
    expect(String(failure)).toMatch(/HTTP 401/u);
  });

  it("reports an unreachable endpoint as transient", async () => {
    const fetcher = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      new EndpointTransport(
        openAiModel,
        "https://staging.test/v1",
        1_000,
        fetcher as never
      ).complete(request())
    ).rejects.toBeInstanceOf(TransientTransportError);
  });
});

// Validation tests the model as served: a self-hosted engine gets the
// inference gateway's reasoning_effort (a hosted API never does).
describe("EndpointTransport sends the serving reasoning effort", () => {
  const sent = async (runtimeTarget: string, reasoningEffort?: "none") => {
    const fetcher = vi.fn(async () => json({ choices: [{ message: { content: '{"verdict":"TRUE"}' } }] }));
    await new EndpointTransport({ ...openAiModel, runtimeTarget } as never, "http://localhost:11434/v1", 1_000, fetcher as never, reasoningEffort).complete(request());
    const [, init] = fetcher.mock.calls[0]! as unknown as [string, RequestInit];
    return JSON.parse(init.body as string) as Record<string, unknown>;
  };

  it("to Ollama and vLLM, as the gateway does", async () => {
    expect((await sent("ollama", "none")).reasoning_effort).toBe("none");
    expect((await sent("vllm", "none")).reasoning_effort).toBe("none");
  });

  it("not to hosted APIs, and not when the gateway sets none", async () => {
    expect(await sent("external_openai", "none")).not.toHaveProperty("reasoning_effort");
    expect(await sent("ollama")).not.toHaveProperty("reasoning_effort");
  });

  it("drops it for an engine that rejects it, and retries once", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(json({ error: { param: "reasoning_effort", code: "unsupported_parameter", message: "unknown" } }, 400))
      .mockResolvedValueOnce(json({ choices: [{ message: { content: '{"verdict":"TRUE"}' } }] }));
    await new EndpointTransport({ ...openAiModel, runtimeTarget: "vllm" } as never, "http://vllm.test/v1", 1_000, fetcher as never, "none").complete(request());
    const [, retry] = fetcher.mock.calls[1]! as unknown as [string, RequestInit];
    expect(JSON.parse(retry.body as string)).not.toHaveProperty("reasoning_effort");
  });
});

describe("EndpointTransport (Anthropic Messages API)", () => {
  const model = {
    id: "federis-claude",
    providerModelId: "claude-sonnet",
    runtimeTarget: "external_anthropic",
    apiKey: "a-1"
  } as const;

  it("sends Anthropic's request shape and auth header and joins the text blocks", async () => {
    const fetcher = vi.fn(async () =>
      json({
        content: [
          { type: "text", text: '{"verdict":' },
          { type: "text", text: '"FALSE"}' }
        ]
      })
    );
    const answer = await new EndpointTransport(
      model,
      "https://foundry.test/anthropic/v1/messages",
      1_000,
      fetcher as never
    ).complete(request());
    expect(answer).toBe('{"verdict":"FALSE"}');
    const [url, init] = fetcher.mock.calls[0]! as unknown as [
      string,
      RequestInit
    ];
    expect(url).toBe("https://foundry.test/anthropic/v1/messages");
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("a-1");
    expect(JSON.parse(init.body as string)).toMatchObject({
      model: "claude-sonnet",
      max_tokens: 800,
      messages: [{ role: "user" }]
    });
  });

  it("fails when the answer has no text", async () => {
    const fetcher = vi.fn(async () => json({ content: [] }));
    await expect(
      new EndpointTransport(
        model,
        "https://foundry.test/v1/messages",
        1_000,
        fetcher as never
      ).complete(request())
    ).rejects.toThrow(/empty answer/u);
  });
});

describe("PlatformInferenceTransport", () => {
  const principal = { id: "system:mrmf-evaluation" } as never;
  const result = (overrides: Record<string, unknown> = {}) => ({
    provider: "vllm",
    model: "m-1",
    answer: '{"verdict":"TRUE"}',
    confidence: 1,
    citations: [],
    notes: [],
    latencyMs: 5,
    degraded: false,
    ...overrides
  });

  it("asks the platform's inference path as an instruction, with the schema, temperature 0 and the reply budget", async () => {
    const generate = vi.fn<(input: unknown) => Promise<ReturnType<typeof result>>>(async () => result());
    await new PlatformInferenceTransport(
      { generate },
      "m-1",
      principal,
      1_000
    ).complete(request());
    expect(generate.mock.calls[0]![0]).toMatchObject({
      task: "instruction",
      requestedModel: "m-1",
      user: principal,
      responseSchema: request().responseSchema,
      sampling: { temperature: 0, maxTokens: 800 }
    });
  });

  it("treats a rate-limited (degraded) answer as transient", async () => {
    const generate = vi.fn(async () =>
      result({ degraded: true, errorStatus: 429, retryAfterMs: 1_500 })
    );
    const failure = await new PlatformInferenceTransport(
      { generate },
      "m-1",
      principal,
      1_000
    )
      .complete(request())
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TransientTransportError);
    expect((failure as TransientTransportError).retryAfterMs).toBe(1_500);
  });

  it("refuses an answer from a fallback model: it says nothing about the model under test", async () => {
    const generate = vi.fn(async () => result({ model: "fallback-model" }));
    await expect(
      new PlatformInferenceTransport(
        { generate },
        "m-1",
        principal,
        1_000
      ).complete(request())
    ).rejects.toThrow(/came from "fallback-model"/u);
  });

  it("bounds a call by its timeout, as a transient failure", async () => {
    const generate = vi.fn(() => new Promise<never>(() => undefined));
    await expect(
      new PlatformInferenceTransport(
        { generate },
        "m-1",
        principal,
        10
      ).complete(request())
    ).rejects.toBeInstanceOf(TransientTransportError);
  });
});
