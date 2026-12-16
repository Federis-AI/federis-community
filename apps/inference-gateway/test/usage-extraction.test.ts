import { describe, expect, it } from "vitest";
import { usageFromRayServePayload, usageFromTritonPayload } from "../src/runtime.js";

describe("usageFromTritonPayload", () => {
  it("extracts real prompt/completion token counts from named KServe v2 output tensors", () => {
    const payload = {
      outputs: [
        { name: "text_output", datatype: "BYTES", shape: [1], data: ["hello"] },
        { name: "sequence_length", datatype: "INT32", shape: [1], data: [42] },
        { name: "input_lengths", datatype: "INT32", shape: [1], data: [17] }
      ]
    };
    expect(usageFromTritonPayload(payload)).toEqual({
      promptTokens: 17,
      completionTokens: 42,
      totalTokens: 59,
      source: "provider"
    });
  });

  it("accepts numeric-string tensor values", () => {
    const payload = {
      outputs: [
        { name: "sequence_length", data: ["12"] },
        { name: "context_length", data: ["8"] }
      ]
    };
    expect(usageFromTritonPayload(payload)).toEqual({
      promptTokens: 8,
      completionTokens: 12,
      totalTokens: 20,
      source: "provider"
    });
  });

  it("prefers a directly embedded usage object when a custom backend provides one", () => {
    const payload = {
      usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 },
      outputs: [{ name: "text_output", data: ["hi"] }]
    };
    expect(usageFromTritonPayload(payload)).toEqual({
      promptTokens: 5,
      completionTokens: 9,
      totalTokens: 14,
      source: "provider"
    });
  });

  it("returns undefined rather than a fabricated split when only one side is known", () => {
    const payload = {
      outputs: [{ name: "sequence_length", data: [42] }]
    };
    expect(usageFromTritonPayload(payload)).toBeUndefined();
  });

  it("returns undefined when the backend reports no usage-related tensors at all", () => {
    const payload = {
      outputs: [{ name: "text_output", data: ["hello world"] }]
    };
    expect(usageFromTritonPayload(payload)).toBeUndefined();
  });

  it("returns undefined for malformed or non-object payloads", () => {
    expect(usageFromTritonPayload(null)).toBeUndefined();
    expect(usageFromTritonPayload("not an object")).toBeUndefined();
    expect(usageFromTritonPayload({ outputs: "not an array" })).toBeUndefined();
  });
});

describe("usageFromRayServePayload", () => {
  it("extracts a real usage split when the deployed Ray Serve app echoes one", () => {
    const payload = {
      answer: "hello",
      usage: { prompt_tokens: 20, completion_tokens: 30, total_tokens: 50 }
    };
    expect(usageFromRayServePayload(payload)).toEqual({
      promptTokens: 20,
      completionTokens: 30,
      totalTokens: 50,
      source: "provider"
    });
  });

  it("derives total_tokens when the upstream omits it", () => {
    const payload = { usage: { prompt_tokens: 4, completion_tokens: 6 } };
    expect(usageFromRayServePayload(payload)).toEqual({
      promptTokens: 4,
      completionTokens: 6,
      totalTokens: 10,
      source: "provider"
    });
  });

  it("returns undefined when the deployed app does not report usage", () => {
    expect(usageFromRayServePayload({ answer: "hello" })).toBeUndefined();
    expect(usageFromRayServePayload(null)).toBeUndefined();
  });
});
