/**
 * Unit coverage for @federis/contracts's triton-protocol.ts — the real
 * Triton KServe v2 request/URL translator shared by
 * apps/inference-gateway's callTriton and apps/api's TritonInferenceAdapter.
 * Lives in apps/api/test/ (packages/contracts has no test runner of its
 * own) since @federis/api already depends on @federis/contracts directly.
 */
import { describe, expect, it } from "vitest";

import { buildTritonDiffusionRequestBody, buildTritonInferRequestBody, resolveTritonInferUrl, resolveTritonStreamUrl, TritonProtocolValidationError } from "@federis/contracts";

describe("buildTritonInferRequestBody", () => {
  it("builds a real v2 tensor-shaped request with the previous hardcoded defaults when nothing is supplied", () => {
    const body = buildTritonInferRequestBody({ prompt: "Hello" });
    expect(body.inputs).toEqual([
      { name: "text_input", shape: [1], datatype: "BYTES", data: ["Hello"] },
      { name: "temperature", shape: [1], datatype: "FP32", data: [0.1] },
      { name: "max_tokens", shape: [1], datatype: "INT32", data: [512] }
    ]);
    expect(body.outputs).toEqual([{ name: "text_output" }]);
    expect(body).not.toHaveProperty("model_name"); // real v2 protocol selects the model via the URL path, not a body field
  });

  it("honors real per-request temperature/max_tokens/loraName/stream when supplied", () => {
    const body = buildTritonInferRequestBody({
      prompt: "Hello",
      temperature: 0.7,
      maxTokens: 128,
      loraName: "my-finetune-v1",
      stream: false,
      requestId: "req-123"
    });
    expect(body.id).toBe("req-123");
    expect(body.inputs).toEqual(
      expect.arrayContaining([
        { name: "text_input", shape: [1], datatype: "BYTES", data: ["Hello"] },
        { name: "stream", shape: [1], datatype: "BOOL", data: [false] },
        { name: "temperature", shape: [1], datatype: "FP32", data: [0.7] },
        { name: "max_tokens", shape: [1], datatype: "INT32", data: [128] },
        { name: "lora_name", shape: [1], datatype: "BYTES", data: ["my-finetune-v1"] }
      ])
    );
  });

  it.each([
    ["empty prompt", { prompt: "   " }],
    ["negative temperature", { prompt: "hi", temperature: -0.1 }],
    ["non-finite temperature", { prompt: "hi", temperature: NaN }],
    ["zero max_tokens", { prompt: "hi", maxTokens: 0 }],
    ["negative max_tokens", { prompt: "hi", maxTokens: -5 }],
    ["non-integer max_tokens", { prompt: "hi", maxTokens: 12.5 }],
    ["empty loraName", { prompt: "hi", loraName: "  " }]
  ])("rejects %s with a clear TritonProtocolValidationError, never silently clamping/dropping it", (_label, options) => {
    expect(() => buildTritonInferRequestBody(options)).toThrow(TritonProtocolValidationError);
  });

  it("sends chat messages as one JSON-encoded BYTES tensor alongside the flattened prompt", () => {
    const messages = [
      { role: "system" as const, content: "Answer only from the evidence." },
      { role: "user" as const, content: "Question: hi" }
    ];
    const body = buildTritonInferRequestBody({ prompt: "Answer only from the evidence.\n\nQuestion: hi", messages });
    expect(body.inputs[0]).toEqual({
      name: "text_input",
      shape: [1],
      datatype: "BYTES",
      data: ["Answer only from the evidence.\n\nQuestion: hi"]
    });
    expect(body.inputs.find((i) => i.name === "messages")).toEqual({
      name: "messages",
      shape: [1],
      datatype: "BYTES",
      data: [JSON.stringify(messages)]
    });
  });

  it("rejects an empty messages list rather than sending a tensor the backend can't template", () => {
    expect(() => buildTritonInferRequestBody({ prompt: "hi", messages: [] })).toThrow(TritonProtocolValidationError);
  });

  it("supports flexible input and output tensor names for custom Triton models", () => {
    const body = buildTritonInferRequestBody({
      prompt: "Custom prompt",
      inputTensorName: "prompt",
      outputTensorNames: ["generated_text", "output"]
    });
    expect(body.inputs[0]?.name).toBe("prompt");
    expect(body.inputs[0]?.data).toEqual(["Custom prompt"]);
    expect(body.outputs).toEqual([{ name: "generated_text" }, { name: "output" }]);
  });
});

describe("buildTritonDiffusionRequestBody", () => {
  it("sends only the prompt tensor the diffusion backend declares", () => {
    expect(buildTritonDiffusionRequestBody("A lighthouse at dusk")).toEqual({
      inputs: [{ name: "text_input", shape: [1], datatype: "BYTES", data: ["A lighthouse at dusk"] }],
      outputs: [{ name: "text_output" }]
    });
  });

  it("rejects an empty prompt", () => {
    expect(() => buildTritonDiffusionRequestBody("  ")).toThrow(TritonProtocolValidationError);
  });
});

describe("resolveTritonInferUrl", () => {
  it("appends /infer to a per-model dynamic-deploy resource URL (ends in /v2/models/<id>)", () => {
    expect(
      resolveTritonInferUrl(
        "http://triton-model-federis-qwen2-vl.inference-services.svc.cluster.local:8000/v2/models/federis-qwen2-vl",
        "federis-qwen2-vl"
      )
    ).toBe("http://triton-model-federis-qwen2-vl.inference-services.svc.cluster.local:8000/v2/models/federis-qwen2-vl/infer");
  });

  it("builds a full /v2/models/<name>/infer path from a bare shared-server base URL", () => {
    expect(resolveTritonInferUrl("http://triton.inference-services.svc.cluster.local:8000", "federis-triton-secure")).toBe(
      "http://triton.inference-services.svc.cluster.local:8000/v2/models/federis-triton-secure/infer"
    );
  });

  it("is idempotent on a URL that's already a complete /infer URL", () => {
    const url = "http://triton.inference-services.svc.cluster.local:8000/v2/models/foo/infer";
    expect(resolveTritonInferUrl(url, "foo")).toBe(url);
  });

  it("trims a trailing slash before deciding how to extend the URL", () => {
    expect(resolveTritonInferUrl("http://triton.svc.cluster.local:8000/v2/models/foo/", "foo")).toBe(
      "http://triton.svc.cluster.local:8000/v2/models/foo/infer"
    );
  });

  it("URL-encodes the model name when building the path itself", () => {
    expect(resolveTritonInferUrl("http://triton.svc.cluster.local:8000", "org/model name")).toBe(
      "http://triton.svc.cluster.local:8000/v2/models/org%2Fmodel%20name/infer"
    );
  });
});

describe("resolveTritonStreamUrl", () => {
  it("resolves /generate_stream endpoint correctly", () => {
    expect(resolveTritonStreamUrl("http://triton.svc.cluster.local:8000", "my-model")).toBe(
      "http://triton.svc.cluster.local:8000/v2/models/my-model/generate_stream"
    );
  });
});

