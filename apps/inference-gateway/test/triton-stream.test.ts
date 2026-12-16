import { describe, expect, it } from "vitest";
import { ApprovedModelRecordSchema, InferenceFabricRequestSchema, ModelMrmfMetadataSchema } from "@federis/contracts";
import { callTriton, callTritonStream, InferenceUpstreamError } from "../src/runtime.js";

const approvedModel = ApprovedModelRecordSchema.parse({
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
  mrmf: ModelMrmfMetadataSchema.parse({ lifecycleState: "ACTIVE" })
});

const input = InferenceFabricRequestSchema.parse({
  question: "hello",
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
    query: "hello",
    documents: [],
    citations: [],
    reasoning: [],
    searchedRegions: ["IN"],
    excludedDocumentIds: [],
    evidenceScore: 0.72
  }
});

describe("callTritonStream", () => {
  it("completes against a buffered (non-decoupled) Triton /infer reply that reports no token usage", async () => {
    // What a real non-decoupled Triton python-backend model returns for a
    // stream=true /infer request: one JSON body, no usage tensors.
    const fetcher = (async () =>
      new Response(
        JSON.stringify({
          model_name: "federis-triton-secure",
          model_version: "1",
          outputs: [{ name: "text_output", datatype: "BYTES", shape: [1], data: ["Hello there."] }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as typeof fetch;

    const chunks = [];
    for await (const chunk of callTritonStream(input, approvedModel, {
      url: "http://triton.test:8000/v2/models/federis-triton-secure/infer",
      timeoutMs: 5_000,
      fetcher
    })) {
      chunks.push(chunk);
    }

    const done = chunks.at(-1);
    expect(done?.type).toBe("done");
    if (done?.type !== "done") return;
    expect(done.result.answer).toBe("Hello there.");
    // No real usage upstream -> omitted, so callers fall back to their own
    // estimate instead of recording fabricated zero-token accounting.
    expect(done.result.usage).toBeUndefined();
  });

  it("fails a rejected stream request with the upstream status and Triton's own error text", async () => {
    const fetcher = (async () =>
      new Response(JSON.stringify({ error: "unexpected shape for input 'text_input'" }), {
        status: 400,
        headers: { "content-type": "application/json" }
      })) as typeof fetch;

    const stream = callTritonStream(input, approvedModel, {
      url: "http://triton.test:8000/v2/models/federis-triton-secure/infer",
      timeoutMs: 5_000,
      fetcher
    });
    const failure = await stream.next().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InferenceUpstreamError);
    expect((failure as InferenceUpstreamError).status).toBe(400);
    expect((failure as InferenceUpstreamError).message).toBe(
      "Triton upstream responded with status 400: unexpected shape for input 'text_input'"
    );
  });
});

describe("callTriton", () => {
  it("classifies a non-OK reply as an InferenceUpstreamError carrying the real status", async () => {
    const fetcher = (async () =>
      new Response(JSON.stringify({ error: "Request for unknown model: 'x' is not found" }), {
        status: 503,
        headers: { "content-type": "application/json", "retry-after": "2" }
      })) as typeof fetch;

    const failure = await callTriton(input, approvedModel, {
      url: "http://triton.test:8000/v2/models/federis-triton-secure/infer",
      timeoutMs: 5_000,
      fetcher
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(InferenceUpstreamError);
    expect((failure as InferenceUpstreamError).status).toBe(503);
    expect((failure as InferenceUpstreamError).message).toContain("is not found");
  });

  it("sends the prompt as system + user chat messages alongside the flattened text_input", async () => {
    let sentBody: { inputs: Array<{ name: string; data: unknown[] }> } | undefined;
    const fetcher = (async (_url: string, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ outputs: [{ name: "text_output", datatype: "BYTES", shape: [1], data: ["Hi."] }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    await callTriton(input, approvedModel, {
      url: "http://triton.test:8000/v2/models/federis-triton-secure/infer",
      timeoutMs: 5_000,
      fetcher
    });

    const textInput = sentBody?.inputs.find((i) => i.name === "text_input")?.data[0] as string;
    const messages = JSON.parse(sentBody?.inputs.find((i) => i.name === "messages")?.data[0] as string) as Array<{
      role: string;
      content: string;
    }>;
    expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(messages[0]!.content).toContain("You are Federis AI, a friendly and helpful assistant.");
    expect(messages[1]!.content).toBe("hello");
    expect(sentBody?.inputs.find((i) => i.name === "temperature")?.data[0]).toBe(0.4);
    expect(textInput).toBe(`${messages[0]!.content}\n\n${messages[1]!.content}`);
  });

  it("reports measured latency rather than the configured timeout", async () => {
    const fetcher = (async () =>
      new Response(
        JSON.stringify({ outputs: [{ name: "text_output", datatype: "BYTES", shape: [1], data: ["Hi."] }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as typeof fetch;

    const result = await callTriton(input, approvedModel, {
      url: "http://triton.test:8000/v2/models/federis-triton-secure/infer",
      timeoutMs: 60_000,
      fetcher
    });

    expect(result.answer).toBe("Hi.");
    expect(result.latencyMs).toBeLessThan(1_000);
  });
});
