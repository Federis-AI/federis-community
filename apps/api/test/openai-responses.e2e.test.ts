import { QueryResponseSchema } from "@federis/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";

// /v1/responses (OpenAI's Responses API) and the content parts both
// OpenAI-compatible routes accept: string image URLs, URLs fetched only when
// configured, and files read to text.

type Captured = {
  task?: string;
  question: string;
  toolConversation?: { messages: Array<{ role: string; content: unknown; tool_calls?: unknown }> };
};

describe("OpenAI Responses API and content parts", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    app = createApp({ config: { FEDERIS_CONTROL_PLANE_STORE_MODE: "file", FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true" } });
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  const stubModel = (reply: (input: Captured) => { answer: string; toolCalls?: unknown[] }) => {
    const calls: Captured[] = [];
    Object.assign(app.platform.queryService as unknown as Record<string, unknown>, {
      inferenceProvider: {
        generate: async (input: Captured & { requestedModel: string; retrieval: { citations: unknown[] } }) => {
          calls.push(input);
          const { answer, toolCalls } =
            input.task === "instruction" ? { answer: '{"route":"GENERAL_KNOWLEDGE","requires_grounding":false}', toolCalls: undefined } : reply(input);
          return {
            provider: "recording-provider",
            model: input.requestedModel,
            answer,
            ...(toolCalls ? { toolCalls } : {}),
            confidence: 0.9,
            citations: input.retrieval.citations,
            notes: [],
            latencyMs: 1,
            degraded: false,
            usage: { promptTokens: 11, completionTokens: 3, totalTokens: 14, source: "provider" }
          };
        }
      }
    });
    return calls;
  };

  const post = (url: string, payload: unknown) => app.inject({ method: "POST", url, payload: payload as Record<string, unknown> });

  it("answers a plain input in the Responses shape", async () => {
    stubModel(() => ({ answer: "Rivers flow to the sea." }));

    const response = await post("/v1/responses", { model: "federis-secure-mini", user: "analyst_l2_india", input: "Tell me one fact about rivers." });

    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      object: "response",
      status: "completed",
      incomplete_details: null,
      model: "federis-secure-mini",
      output_text: "Rivers flow to the sea.",
      output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Rivers flow to the sea.", annotations: [] }] }],
      usage: { input_tokens: 11, output_tokens: 3, total_tokens: 14 }
    });
    expect(String(body.id)).toMatch(/^resp_/u);
  });

  it("streams Responses events as the model writes", async () => {
    vi.spyOn(app.platform.queryService, "executeStream").mockImplementation(async function* () {
      yield { type: "token", token: "Hello" };
      yield { type: "token", token: " world" };
      yield {
        type: "done",
        response: {
          requestId: "req_r",
          traceId: "trace_r",
          finalAnswer: "Hello world",
          finalStatus: "ANSWERED",
          trace: { inference: { usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 } } }
        } as never
      };
    });
    vi.spyOn(QueryResponseSchema, "parse").mockImplementation((value: unknown) => value as never);

    const response = await post("/v1/responses", { model: "federis-secure-mini", user: "analyst_l2_india", input: "Say hello.", stream: true });

    const events = response.body
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => ({ type: /^event: (.+)$/mu.exec(frame)?.[1], data: JSON.parse(/^data: (.+)$/mu.exec(frame)![1]!) as Record<string, unknown> }));
    expect(events.map((event) => event.type)).toEqual([
      "response.created",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed"
    ]);
    expect(events.map((event) => event.data.sequence_number)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(events.at(-1)!.data.response).toMatchObject({ status: "completed", output_text: "Hello world", usage: { total_tokens: 7 } });
  });

  it("runs function tools: returns function_call items, then continues from function_call_output", async () => {
    const tools = [{ type: "function", name: "get_balance", description: "Balance", parameters: { type: "object", properties: { account: { type: "string" } } } }];
    let calls = stubModel(() => ({ answer: "", toolCalls: [{ id: "call_9", type: "function", function: { name: "get_balance", arguments: '{"account":"42"}' } }] }));

    const first = await post("/v1/responses", { model: "federis-secure-mini", user: "analyst_l2_india", tools, input: "Balance of account 42?" });

    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      status: "completed",
      output: [{ type: "function_call", call_id: "call_9", name: "get_balance", arguments: '{"account":"42"}', status: "completed" }]
    });
    expect(calls.find((call) => call.task === "tools")).toBeDefined();

    calls = stubModel(() => ({ answer: "Account 42 holds 1,200 INR." }));
    const second = await post("/v1/responses", {
      model: "federis-secure-mini",
      user: "analyst_l2_india",
      tools,
      input: [
        { role: "user", content: "Balance of account 42?" },
        { type: "function_call", call_id: "call_9", name: "get_balance", arguments: '{"account":"42"}' },
        { type: "function_call_output", call_id: "call_9", output: "1,200 INR" }
      ]
    });

    expect(second.json()).toMatchObject({ output_text: "Account 42 holds 1,200 INR." });
    expect(calls.find((call) => call.task === "tools")!.toolConversation!.messages.slice(-2)).toMatchObject([
      { role: "assistant", tool_calls: [{ id: "call_9" }] },
      { role: "tool", content: "1,200 INR" }
    ]);
  });

  it("reads an attached file to text, as evidence the answer is grounded in", async () => {
    const calls = stubModel(() => ({ answer: "The limit is 5 lakh." }));
    const execute = vi.spyOn(app.platform.queryService, "execute");
    const notes = Buffer.from("Branch policy: the daily cash withdrawal limit is 5 lakh.").toString("base64");

    const response = await post("/v1/responses", {
      model: "federis-secure-mini",
      user: "analyst_l2_india",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "What is the withdrawal limit in this file?" },
            { type: "input_file", filename: "policy.txt", file_data: `data:text/plain;base64,${notes}` }
          ]
        }
      ]
    });

    expect(response.statusCode).toBe(200);
    const executed = execute.mock.calls.at(-1)![0] as { question: string; attachmentEvidence?: unknown };
    expect(executed.question).toContain("[attachment: policy.txt]\nBranch policy: the daily cash withdrawal limit is 5 lakh.");
    expect(executed.attachmentEvidence).toEqual([{ name: "policy.txt", text: "Branch policy: the daily cash withdrawal limit is 5 lakh." }]);
    expect(calls.some((call) => call.question.includes("5 lakh"))).toBe(true);
  });

  it("sends a file in a tool turn to the model as text the turn's governance read", async () => {
    const calls = stubModel(() => ({ answer: "Noted." }));
    const notes = Buffer.from("Ledger: account 42 has 1,200 INR.").toString("base64");

    const response = await post("/v1/chat/completions", {
      model: "federis-secure-mini",
      user: "analyst_l2_india",
      tools: [{ type: "function", function: { name: "noop" } }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Use this ledger." },
            { type: "file", file: { filename: "ledger.txt", file_data: `data:text/plain;base64,${notes}` } }
          ]
        }
      ]
    });

    expect(response.statusCode).toBe(200);
    const sent = calls.find((call) => call.task === "tools")!.toolConversation!.messages.at(-1)!.content as Array<{ type: string; text?: string }>;
    expect(sent.map((part) => part.text).join("\n")).toContain("[file: ledger.txt]\nLedger: account 42 has 1,200 INR.");
  });

  it("refuses an image URL when fetching is off, and file references without data", async () => {
    stubModel(() => ({ answer: "unused" }));

    const remote = await post("/v1/chat/completions", {
      model: "federis-secure-mini",
      user: "analyst_l2_india",
      messages: [{ role: "user", content: [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: "https://example.com/cat.png" }] }]
    });
    expect(remote.statusCode).toBe(400);
    expect(remote.json()).toMatchObject({ error: { code: "invalid_image", message: expect.stringContaining("not fetched on this deployment") } });

    const fileRef = await post("/v1/chat/completions", {
      model: "federis-secure-mini",
      user: "analyst_l2_india",
      messages: [{ role: "user", content: [{ type: "text", text: "Summarize." }, { type: "file", file: { file_id: "file_123" } }] }]
    });
    expect(fileRef.statusCode).toBe(400);
    expect(fileRef.json()).toMatchObject({ error: { code: "invalid_file", message: expect.stringContaining("file_123 was not found") } });
  });

  it("answers an unknown previous_response_id with a 404", async () => {
    const response = await post("/v1/responses", { model: "federis-secure-mini", user: "analyst_l2_india", input: "Continue.", previous_response_id: "resp_unknown" });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: "response_not_found", param: "previous_response_id" } });
  });
});
