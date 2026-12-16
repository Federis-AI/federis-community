import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import {
  buildChatPublicWebSearchProvider,
  DemoChatMultimodalProvider,
  DemoPublicWebSearchProvider,
  DisabledChatMultimodalProvider,
  DisabledPublicWebSearchProvider,
  HttpChatMultimodalProvider,
  loadChatCapabilityConfig,
  PerConversationVisionMultimodalProvider,
  MultimodalPublicWebSearchProvider,
  VisionModelUnavailableError,
  NativePublicWebSearchProvider,
  SearXngPublicWebSearchProvider
} from "../src/infrastructure/chat-capabilities.js";

describe("PerConversationVisionMultimodalProvider", () => {
  const image = Buffer.from("fake-image-bytes");
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const tritonText = (text: string) =>
    jsonResponse({ outputs: [{ name: "text_output", datatype: "BYTES", shape: [1], data: [text] }] });
  const vllmVision = {
    id: "federis-qwen2-vl",
    endpointUrl: "http://vlm.internal/v1",
    providerModelId: "Qwen/Qwen2-VL-2B-Instruct",
    runtimeTarget: "vllm",
    inputModalities: ["text", "image"]
  };
  const tritonVision = {
    id: "federis-qwen2-vl-triton",
    endpointUrl: "http://triton-model-federis-qwen2-vl-triton.inference-services.svc.cluster.local:8000/v2/models/federis-qwen2-vl-triton",
    providerModelId: "Qwen/Qwen2-VL-2B-Instruct",
    runtimeTarget: "triton",
    tritonBackend: "vllm" as const,
    inputModalities: ["text", "image"]
  };
  const tritonDiffusion = {
    id: "federis-sd",
    endpointUrl: "http://triton-model-federis-sd.inference-services.svc.cluster.local:8000/v2/models/federis-sd",
    providerModelId: "org/sd",
    runtimeTarget: "triton",
    tritonBackend: "pytorch_diffusion" as const,
    inputModalities: ["text"],
    outputModalities: ["image"]
  };
  const upload = (modelId: string) =>
    ({ name: "lobby.png", mediaType: "image/png", bytes: image, classification: "SECRET", modelId }) as const;

  it("sends an image to an OpenAI-compatible vision model's /chat/completions", async () => {
    const fetcher = vi.fn(async () => jsonResponse({ choices: [{ message: { content: "A photograph of a bank branch lobby." } }] }));
    const resolve = vi.fn(async () => vllmVision);
    const provider = new PerConversationVisionMultimodalProvider(new DisabledChatMultimodalProvider(), resolve, fetcher as unknown as typeof fetch);

    const result = await provider.processArtifact(upload("federis-qwen2-vl"));

    expect(result).toMatchObject({ verdict: "CLEAN", derivedText: "A photograph of a bank branch lobby." });
    expect(resolve).toHaveBeenCalledWith("federis-qwen2-vl");
    expect(fetcher).toHaveBeenCalledWith("http://vlm.internal/v1/chat/completions", expect.any(Object));
    // Model Factory serves vLLM under the catalog id (--served-model-name),
    // not the Hugging Face repo id.
    const body = JSON.parse((fetcher.mock.calls[0] as unknown as [string, { body: string }])[1].body) as { model: string };
    expect(body.model).toBe("federis-qwen2-vl");
  });

  it("sends an image to a Triton vision model through /infer, as an image part of the messages tensor", async () => {
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => tritonText("  A bar chart of quarterly deposits. "));
    const provider = new PerConversationVisionMultimodalProvider(
      new DisabledChatMultimodalProvider(),
      async () => tritonVision,
      fetcher as unknown as typeof fetch
    );

    const result = await provider.processArtifact(upload(tritonVision.id));

    expect(result.derivedText).toBe("A bar chart of quarterly deposits.");
    expect(fetcher.mock.calls[0]![0]).toBe(`${tritonVision.endpointUrl}/infer`);
    const body = JSON.parse(String(fetcher.mock.calls[0]![1]!.body)) as { inputs: Array<{ name: string; data: unknown[] }> };
    const messages = JSON.parse(String(body.inputs.find((i) => i.name === "messages")!.data[0])) as Array<{
      role: string;
      content: Array<{ type: string; image_url?: { url: string } }>;
    }>;
    expect(messages[0]!.role).toBe("user");
    expect(messages[0]!.content[1]).toEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${image.toString("base64")}` } });
    // Room for the description and the image's own text.
    expect(body.inputs.find((i) => i.name === "max_tokens")!.data[0]).toBe(1200);
  });

  it("sends an image to an external OpenAI-compatible model at its own URL with its api-key", async () => {
    const azure = {
      id: "federis-azure-gpt",
      endpointUrl: "https://foundry.example.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21",
      providerModelId: "gpt-4o",
      runtimeTarget: "external_openai",
      inputModalities: ["text", "image"],
      apiKey: "azure-secret"
    };
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () =>
      jsonResponse({ choices: [{ message: { content: "A cheque, partly filled in." } }] })
    );
    const provider = new PerConversationVisionMultimodalProvider(new DisabledChatMultimodalProvider(), async () => azure, fetcher as unknown as typeof fetch);

    const result = await provider.processArtifact(upload(azure.id));

    expect(result.derivedText).toBe("A cheque, partly filled in.");
    expect(fetcher.mock.calls[0]![0]).toBe(azure.endpointUrl);
    expect(fetcher.mock.calls[0]![1]!.headers).toMatchObject({ "api-key": "azure-secret" });
  });

  it("sends an image to an Anthropic model in the Messages API format with x-api-key", async () => {
    const claude = {
      id: "federis-claude",
      endpointUrl: "https://foundry.example.azure.com/anthropic/v1/messages",
      providerModelId: "claude-sonnet-5-5",
      runtimeTarget: "external_anthropic",
      inputModalities: ["text", "image"],
      apiKey: "anthropic-secret"
    };
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () =>
      jsonResponse({ content: [{ type: "text", text: "A KYC form " }, { type: "text", text: "with a photo." }] })
    );
    const provider = new PerConversationVisionMultimodalProvider(new DisabledChatMultimodalProvider(), async () => claude, fetcher as unknown as typeof fetch);

    const result = await provider.processArtifact(upload(claude.id));

    expect(result.derivedText).toBe("A KYC form with a photo.");
    expect(fetcher.mock.calls[0]![0]).toBe(claude.endpointUrl);
    expect(fetcher.mock.calls[0]![1]!.headers).toMatchObject({ "x-api-key": "anthropic-secret", "anthropic-version": "2023-06-01" });
    const body = JSON.parse(String(fetcher.mock.calls[0]![1]!.body)) as {
      model: string;
      messages: Array<{ content: Array<{ type: string; source?: { type: string; media_type: string; data: string } }> }>;
    };
    expect(body.model).toBe("claude-sonnet-5-5");
    expect(body.messages[0]!.content[0]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: image.toString("base64") }
    });
  });

  it("reads an image again for one question, with the question in the prompt", async () => {
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () =>
      jsonResponse({ choices: [{ message: { content: "FORM KYC-12\nName: ____" } }] })
    );
    const provider = new PerConversationVisionMultimodalProvider(new DisabledChatMultimodalProvider(), async () => vllmVision, fetcher as unknown as typeof fetch);

    const reading = await provider.readImage({ modelId: vllmVision.id, name: "form.png", mediaType: "image/png", bytes: image, question: "extract the text in that image" });

    expect(reading).toBe("FORM KYC-12\nName: ____");
    const body = JSON.parse(String(fetcher.mock.calls[0]![1]!.body)) as {
      max_tokens: number;
      messages: Array<{ content: Array<{ type: string; text?: string }> }>;
    };
    expect(body.messages[0]!.content[0]!.text).toContain('"extract the text in that image"');
    expect(body.max_tokens).toBe(2000);

    // A model that can't see images reads nothing.
    const textOnly = new PerConversationVisionMultimodalProvider(
      new DisabledChatMultimodalProvider(),
      async () => ({ ...vllmVision, inputModalities: ["text"] }),
      fetcher as unknown as typeof fetch
    );
    expect(await textOnly.readImage({ modelId: vllmVision.id, name: "form.png", mediaType: "image/png", bytes: image, question: "q" })).toBeUndefined();
  });

  it("fails the upload with the real error when the configured vision model can't analyze it — no silent fallback", async () => {
    const fetcher = vi.fn(async () => new Response("model not ready", { status: 503 }));
    const fallback = new DemoChatMultimodalProvider();
    const fallbackSpy = vi.spyOn(fallback, "processArtifact");
    const provider = new PerConversationVisionMultimodalProvider(fallback, async () => tritonVision, fetcher as unknown as typeof fetch);

    await expect(provider.processArtifact(upload(tritonVision.id))).rejects.toThrow(
      /vision model "federis-qwen2-vl-triton" could not analyze the image: model endpoint returned 503: model not ready/u
    );
    await expect(provider.processArtifact(upload(tritonVision.id))).rejects.toBeInstanceOf(VisionModelUnavailableError);
    expect(fallbackSpy).not.toHaveBeenCalled();
  });

  it("fails when the model answers with no description", async () => {
    const provider = new PerConversationVisionMultimodalProvider(
      new DemoChatMultimodalProvider(),
      async () => tritonVision,
      (async () => tritonText("   ")) as unknown as typeof fetch
    );
    await expect(provider.processArtifact(upload(tritonVision.id))).rejects.toThrow("no description");
  });

  it.each([
    ["a model without image input", { ...vllmVision, inputModalities: ["text"] }],
    ["a vision model declared on Triton's text-only pytorch backend", { ...tritonVision, tritonBackend: "pytorch" as const }],
    ["an unknown model", undefined]
  ])("hands %s to the wrapped provider without calling any model", async (_label, model) => {
    const fetcher = vi.fn();
    const fallback = new DemoChatMultimodalProvider();
    const provider = new PerConversationVisionMultimodalProvider(fallback, async () => model, fetcher as unknown as typeof fetch);

    const result = await provider.processArtifact(upload("m"));

    expect(result.verdict).toBe("CLEAN");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("never calls the vision model for a non-image artifact", async () => {
    const resolve = vi.fn();
    const provider = new PerConversationVisionMultimodalProvider(new DemoChatMultimodalProvider(), resolve, vi.fn() as unknown as typeof fetch);

    await provider.processArtifact({ name: "notes.txt", mediaType: "text/plain", bytes: Buffer.from("hello"), classification: "SECRET", modelId: "federis-qwen2-vl" });

    expect(resolve).not.toHaveBeenCalled();
  });

  it("generates an image with the conversation's Triton diffusion model", async () => {
    const png = Buffer.from("\x89PNG-bytes");
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) =>
      url.endsWith("/config")
        ? new Response(JSON.stringify({ input: [{ name: "text_input" }, { name: "aspect_ratio", optional: true }] }), { status: 200 })
        : tritonText(`data:image/png;base64,${png.toString("base64")}`)
    );
    const provider = new PerConversationVisionMultimodalProvider(
      new DisabledChatMultimodalProvider(),
      async () => tritonDiffusion,
      fetcher as unknown as typeof fetch
    );

    expect(await provider.generatesImagesFor("federis-sd")).toBe(true);
    const generated = await provider.generateImage({ prompt: "a lighthouse at dusk", aspectRatio: "16:9", classification: "PUBLIC", modelId: "federis-sd" });

    expect(generated).toMatchObject({ mediaType: "image/png", summary: "Image generated by federis-sd." });
    expect(generated.bytes.equals(png)).toBe(true);
    const infer = fetcher.mock.calls.find(([url]) => url.endsWith("/infer"))!;
    expect(infer[0]).toBe(`${tritonDiffusion.endpointUrl}/infer`);
    const body = JSON.parse(String(infer[1]!.body)) as { inputs: Array<{ name: string; data: unknown[] }> };
    expect(body.inputs.find((i) => i.name === "text_input")!.data[0]).toBe("a lighthouse at dusk");
    expect(body.inputs.find((i) => i.name === "aspect_ratio")!.data[0]).toBe("16:9");
  });

  it("sends a deployment from before the optional diffusion inputs only the prompt", async () => {
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) =>
      url.endsWith("/config")
        ? new Response(JSON.stringify({ input: [{ name: "text_input" }] }), { status: 200 })
        : tritonText(`data:image/png;base64,${Buffer.from("\x89PNG").toString("base64")}`)
    );
    const provider = new PerConversationVisionMultimodalProvider(new DisabledChatMultimodalProvider(), async () => tritonDiffusion, fetcher as unknown as typeof fetch);

    expect(await provider.takesReferenceImages("federis-sd")).toBe(false);
    await provider.generateImage({
      prompt: "a lighthouse",
      aspectRatio: "16:9",
      classification: "PUBLIC",
      modelId: "federis-sd",
      referenceImage: { mediaType: "image/png", bytes: Buffer.from("\x89PNG") }
    });
    const infer = fetcher.mock.calls.find(([url]) => url.endsWith("/infer"))!;
    expect((JSON.parse(String(infer[1]!.body)) as { inputs: Array<{ name: string }> }).inputs.map((i) => i.name)).toEqual(["text_input"]);
  });

  it("rejects a diffusion model that returns video for an image request", async () => {
    const provider = new PerConversationVisionMultimodalProvider(
      new DisabledChatMultimodalProvider(),
      async () => tritonDiffusion,
      (async () => tritonText("data:video/mp4;base64,AAAA")) as unknown as typeof fetch
    );
    await expect(
      provider.generateImage({ prompt: "a lighthouse", aspectRatio: "1:1", classification: "PUBLIC", modelId: "federis-sd" })
    ).rejects.toThrow("generates video");
  });

  it("leaves image generation to the wrapped provider for models that don't generate images in their runtime", async () => {
    const fetcher = vi.fn();
    const fallback = new DemoChatMultimodalProvider();
    const provider = new PerConversationVisionMultimodalProvider(fallback, async () => tritonVision, fetcher as unknown as typeof fetch);

    expect(await provider.generatesImagesFor(tritonVision.id)).toBe(false);
    const generated = await provider.generateImage({ prompt: "a lighthouse", aspectRatio: "1:1", classification: "PUBLIC", modelId: tritonVision.id });

    expect(generated.summary).toContain("demonstration");
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("chat multimodal provider adapters", () => {
  it("uses the replaceable authenticated HTTP gateway contract", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input.toString()).pathname;
      const response = path === "/v1/artifacts/process"
        ? { verdict: "CLEAN", derivedText: "extracted", summary: "validated" }
        : path === "/v1/search"
          ? {
              results: [
                {
                  title: "Source",
                  url: "https://example.com/source",
                  excerpt: "Public evidence",
                  score: 0.8
                }
              ]
            }
          : {
              mediaType: path.includes("audio") ? "audio/wav" : "image/png",
              dataBase64: Buffer.from("media").toString("base64"),
              summary: "generated"
            };
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer gateway-token");
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });
    const provider = new HttpChatMultimodalProvider({
      endpoint: "https://multimodal.internal",
      apiKey: "gateway-token",
      timeoutMs: 2_000,
      fetcher: fetcher as typeof fetch
    });

    expect(
      await provider.processArtifact({
        name: "brief.pdf",
        mediaType: "application/pdf",
        bytes: Buffer.from("%PDF-1.7"),
        classification: "CONFIDENTIAL"
      })
    ).toMatchObject({ verdict: "CLEAN", derivedText: "extracted" });
    const searchOutcome = await provider.searchPublicWeb({ query: "public", limit: 5 });
    expect(searchOutcome.error).toBeUndefined();
    expect(searchOutcome.results).toHaveLength(1);
    expect(
      (await provider.generateImage({ prompt: "diagram", aspectRatio: "1:1", classification: "PUBLIC" })).mediaType
    ).toBe("image/png");
    expect(
      (await provider.synthesizeSpeech({ text: "hello", voice: "default", classification: "PUBLIC" })).mediaType
    ).toBe("audio/wav");
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("keeps basic text attachments available when advanced providers are disabled", async () => {
    const provider = new DisabledChatMultimodalProvider();
    const result = await provider.processArtifact({
      name: "notes.txt",
      mediaType: "text/plain",
      bytes: Buffer.from("governed text"),
      classification: "CONFIDENTIAL"
    });
    expect(result).toMatchObject({ verdict: "CLEAN", derivedText: "governed text" });
    await expect(
      provider.generateImage({ prompt: "diagram", aspectRatio: "1:1", classification: "PUBLIC" })
    ).rejects.toThrow("not been configured");
  });

  it("DisabledChatMultimodalProvider.searchPublicWeb still throws — it's a programming-error guard, not a reportable search failure", async () => {
    const provider = new DisabledChatMultimodalProvider();
    await expect(provider.searchPublicWeb({ query: "anything", limit: 5 })).rejects.toThrow(
      "not been configured"
    );
  });

  it("fails closed for incomplete external configuration", () => {
    expect(() =>
      loadChatCapabilityConfig({ FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE: "http" })
    ).toThrow("FEDERIS_CHAT_MULTIMODAL_ENDPOINT");
    expect(() =>
      loadChatCapabilityConfig({ FEDERIS_CHAT_ARTIFACT_STORE_MODE: "s3" })
    ).toThrow("S3 artifact mode requires");
  });

  it("supports admin-controlled native public web grounding without multimodal tools", async () => {
    const fetcher = vi.fn(async () =>
      new Response(
        JSON.stringify({
          Heading: "Repo rate",
          AbstractText: "The policy repo rate is a benchmark interest rate.",
          AbstractURL: "https://example.com/repo-rate",
          RelatedTopics: [
            {
              FirstURL: "https://example.com/monetary-policy",
              Text: "Monetary policy - central bank rate decisions"
            }
          ]
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      )
    );
    const config = loadChatCapabilityConfig({
      FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE: "disabled",
      FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE: "native"
    });
    const provider = buildChatPublicWebSearchProvider(
      config,
      new DisabledChatMultimodalProvider(),
      fetcher as typeof fetch
    );

    expect(provider.enabled).toBe(true);
    const outcome = await provider.searchPublicWeb({ query: "repo rate", limit: 5 });
    expect(outcome.error).toBeUndefined();
    expect(outcome.results[0]).toMatchObject({
      title: "Repo rate",
      url: "https://example.com/repo-rate"
    });
  });
});

describe("WebSearchOutcome — success/failure reporting across every provider", () => {
  // The core bug this whole layer exists to fix: a provider used to collapse
  // "the search failed" and "the search found nothing" into the same empty
  // array, with the actual error discarded. Every provider below must
  // report a real failure through `.error`, distinctly from a genuine
  // zero-result search, and must never let that failure become a thrown
  // exception the chat route would have to handle as a 500.

  describe("SearXngPublicWebSearchProvider", () => {
    it("returns results with no error on a healthy response", async () => {
      const fetcher = vi.fn(async () =>
        new Response(
          JSON.stringify({
            results: [{ title: "Result", url: "https://example.com/a", content: "Snippet" }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );
      const provider = new SearXngPublicWebSearchProvider("http://searxng.internal:8080", fetcher as typeof fetch);
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.error).toBeUndefined();
      expect(outcome.results).toEqual([
        { title: "Result", url: "https://example.com/a", excerpt: "Snippet", score: 0.95 }
      ]);
    });

    it("reports a network failure (unreachable instance) as an error, not a silent empty array", async () => {
      const fetcher = vi.fn(async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.5:8080");
      });
      const provider = new SearXngPublicWebSearchProvider("http://searxng.internal:8080", fetcher as typeof fetch);
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.results).toEqual([]);
      expect(outcome.error).toContain("ECONNREFUSED");
    });

    it("reports a non-OK HTTP response as an error", async () => {
      const fetcher = vi.fn(async () => new Response("Internal Server Error", { status: 500 }));
      const provider = new SearXngPublicWebSearchProvider("http://searxng.internal:8080", fetcher as typeof fetch);
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.results).toEqual([]);
      expect(outcome.error).toContain("500");
    });

    it("reports malformed/schema-invalid JSON as an error", async () => {
      const fetcher = vi.fn(async () =>
        new Response(JSON.stringify({ results: [{ url: "not-a-valid-url" }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      );
      const provider = new SearXngPublicWebSearchProvider("http://searxng.internal:8080", fetcher as typeof fetch);
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.results).toEqual([]);
      expect(outcome.error).toBeTruthy();
    });

    it("reports a response body that isn't valid JSON at all as an error", async () => {
      const fetcher = vi.fn(async () => new Response("<html>not json</html>", { status: 200 }));
      const provider = new SearXngPublicWebSearchProvider("http://searxng.internal:8080", fetcher as typeof fetch);
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.results).toEqual([]);
      expect(outcome.error).toBeTruthy();
    });
  });

  describe("NativePublicWebSearchProvider", () => {
    it("uses Brave when configured and succeeds", async () => {
      const fetcher = vi.fn(async () =>
        new Response(
          JSON.stringify({ web: { results: [{ title: "Brave result", url: "https://example.com/brave", description: "desc" }] } }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );
      const provider = new NativePublicWebSearchProvider(fetcher as typeof fetch, "brave-key");
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.error).toBeUndefined();
      expect(outcome.results[0]?.title).toBe("Brave result");
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("falls through to DuckDuckGo when Brave fails, with no error surfaced (fallback succeeded)", async () => {
      let call = 0;
      const fetcher = vi.fn(async () => {
        call += 1;
        if (call === 1) return new Response("rate limited", { status: 429 });
        return new Response(
          JSON.stringify({ Heading: "DDG", AbstractText: "abstract", AbstractURL: "https://example.com/ddg" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      });
      const provider = new NativePublicWebSearchProvider(fetcher as typeof fetch, "brave-key");
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.error).toBeUndefined();
      expect(outcome.results[0]?.url).toBe("https://example.com/ddg");
      expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it("reports a combined error when Brave AND the DuckDuckGo fallback both fail", async () => {
      const fetcher = vi.fn(async () => new Response("down", { status: 503 }));
      const provider = new NativePublicWebSearchProvider(fetcher as typeof fetch, "brave-key");
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.results).toEqual([]);
      expect(outcome.error).toContain("Brave Search failed");
      expect(outcome.error).toContain("DuckDuckGo failed");
      expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it("reports an error when no Brave key is configured and DuckDuckGo alone fails", async () => {
      const fetcher = vi.fn(async () => new Response("down", { status: 503 }));
      const provider = new NativePublicWebSearchProvider(fetcher as typeof fetch);
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.results).toEqual([]);
      expect(outcome.error).toContain("DuckDuckGo failed");
      expect(outcome.error).not.toContain("Brave");
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
  });

  describe("HttpChatMultimodalProvider.searchPublicWeb", () => {
    it("reports a network failure as an error instead of throwing", async () => {
      const fetcher = vi.fn(async () => {
        throw new Error("fetch failed: getaddrinfo ENOTFOUND multimodal.internal");
      });
      const provider = new HttpChatMultimodalProvider({
        endpoint: "https://multimodal.internal",
        timeoutMs: 2_000,
        fetcher: fetcher as typeof fetch
      });
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.results).toEqual([]);
      expect(outcome.error).toContain("ENOTFOUND");
    });

    it("reports a non-OK gateway response as an error instead of throwing", async () => {
      const fetcher = vi.fn(async () => new Response("bad gateway", { status: 502 }));
      const provider = new HttpChatMultimodalProvider({
        endpoint: "https://multimodal.internal",
        timeoutMs: 2_000,
        fetcher: fetcher as typeof fetch
      });
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.results).toEqual([]);
      expect(outcome.error).toContain("502");
    });

    it("reports a schema-invalid gateway response as an error instead of throwing", async () => {
      const fetcher = vi.fn(async () =>
        new Response(JSON.stringify({ results: "not-an-array" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      );
      const provider = new HttpChatMultimodalProvider({
        endpoint: "https://multimodal.internal",
        timeoutMs: 2_000,
        fetcher: fetcher as typeof fetch
      });
      const outcome = await provider.searchPublicWeb({ query: "test", limit: 5 });
      expect(outcome.results).toEqual([]);
      expect(outcome.error).toBeTruthy();
    });
  });

  describe("Demo providers — always succeed, never report an error", () => {
    it("DemoPublicWebSearchProvider", async () => {
      const outcome = await new DemoPublicWebSearchProvider().searchPublicWeb({ query: "x" });
      expect(outcome.error).toBeUndefined();
      expect(outcome.results).toHaveLength(1);
    });

    it("DemoChatMultimodalProvider", async () => {
      const outcome = await new DemoChatMultimodalProvider().searchPublicWeb({ query: "x" });
      expect(outcome.error).toBeUndefined();
      expect(outcome.results).toHaveLength(1);
    });
  });

  describe("DisabledPublicWebSearchProvider", () => {
    it("still throws — callers must check .enabled before calling, this is a guard not a search failure", async () => {
      const provider = new DisabledPublicWebSearchProvider();
      expect(provider.enabled).toBe(false);
      await expect(provider.searchPublicWeb({ query: "x", limit: 5 })).rejects.toThrow(
        "not been enabled"
      );
    });
  });

  describe("MultimodalPublicWebSearchProvider", () => {
    it("forwards a successful outcome from the wrapped multimodal provider unchanged", async () => {
      const wrapped = new DemoChatMultimodalProvider();
      const provider = new MultimodalPublicWebSearchProvider(wrapped);
      expect(provider.enabled).toBe(true);
      const outcome = await provider.searchPublicWeb({ query: "x", limit: 5 });
      expect(outcome.error).toBeUndefined();
      expect(outcome.results).toHaveLength(1);
    });

    it("throws when the wrapped provider doesn't expose public web search", async () => {
      const provider = new MultimodalPublicWebSearchProvider(new DisabledChatMultimodalProvider());
      expect(provider.enabled).toBe(false);
      await expect(provider.searchPublicWeb({ query: "x", limit: 5 })).rejects.toThrow(
        "does not expose public-web search"
      );
    });

    it("defense in depth: converts an unexpected throw from the wrapped provider into a reported error instead of propagating", async () => {
      const throwingProvider = new DemoChatMultimodalProvider();
      vi.spyOn(throwingProvider, "searchPublicWeb").mockRejectedValue(
        new Error("unexpected wrapped-provider crash")
      );
      const provider = new MultimodalPublicWebSearchProvider(throwingProvider);
      const outcome = await provider.searchPublicWeb({ query: "x", limit: 5 });
      expect(outcome.results).toEqual([]);
      expect(outcome.error).toContain("unexpected wrapped-provider crash");
    });
  });
});

describe("DisabledChatMultimodalProvider attached documents", () => {
  const provider = new DisabledChatMultimodalProvider();
  const fixture = (ext: string) => readFileSync(new URL(`./fixtures/sample-document.${ext}`, import.meta.url));
  const read = (name: string, mediaType: string, bytes: Buffer) =>
    provider.processArtifact({ name, mediaType, bytes, classification: "CONFIDENTIAL" });

  it("reads PDF, Word and Markdown in-process, with no external service", async () => {
    expect(provider.capabilities.binaryDocuments).toBe(true);
    for (const [name, mediaType, bytes] of [
      ["memo.pdf", "application/pdf", fixture("pdf")],
      ["memo.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", fixture("docx")],
      ["memo.md", "text/markdown", Buffer.from("# Quokka Migration Memo\n\nReference code XZQ-4471.")]
    ] as const) {
      const result = await read(name, mediaType, bytes);
      expect(result.verdict).toBe("CLEAN");
      expect(result.derivedText).toContain("XZQ-4471");
    }
  });

  it("says why it can't read a PDF without a text layer, or PowerPoint/Excel", async () => {
    const blank = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF", "ascii");
    await expect(read("scan.pdf", "application/pdf", blank)).rejects.toThrow(/scan\.pdf/u);
    await expect(read("deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", Buffer.from("PK")))
      .rejects.toThrow(/PDF or Word/u);
  });
});
