import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";

// /v1/files (upload once, reference by file_id) and stored /v1/responses
// (GET, DELETE, previous_response_id), both owner-scoped in the chat
// artifact store.

type Captured = { task?: string; question: string; history?: Array<{ role: string; content: string }>; toolConversation?: { messages: Array<{ role: string; content: unknown }> } };

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

describe("OpenAI files and stored responses", () => {
  let app: ReturnType<typeof createApp>;
  let calls: Captured[];

  beforeEach(async () => {
    app = createApp({
      config: { FEDERIS_CONTROL_PLANE_STORE_MODE: "file", FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true" },
      chatCapabilityConfig: { FEDERIS_CHAT_ARTIFACT_STORE_MODE: "memory" }
    });
    await app.ready();
    calls = [];
    Object.assign(app.platform.queryService as unknown as Record<string, unknown>, {
      inferenceProvider: {
        generate: async (input: Captured & { requestedModel: string; retrieval: { citations: unknown[] } }) => {
          calls.push(input);
          return {
            provider: "recording-provider",
            model: input.requestedModel,
            answer: input.task === "instruction" ? '{"route":"GENERAL_KNOWLEDGE","requires_grounding":false}' : `Answer ${calls.length}.`,
            confidence: 0.9,
            citations: input.retrieval.citations,
            notes: [],
            latencyMs: 1,
            degraded: false
          };
        }
      }
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  const upload = (user: string, name: string, type: string, bytes: Buffer) => {
    const boundary = "----federis-files";
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nuser_data\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);
    return app.inject({
      method: "POST",
      url: "/v1/files",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "x-federis-user-id": user },
      payload
    });
  };
  const as = (user: string) => ({ "x-federis-user-id": user });

  it("uploads a document, serves it back, answers from it by file_id, and deletes it — for its owner only", async () => {
    const policy = Buffer.from("Branch policy: the daily cash withdrawal limit is 5 lakh.");
    const created = await upload("analyst_l2_india", "policy.txt", "text/plain", policy);
    expect(created.statusCode).toBe(200);
    const file = created.json() as { id: string; object: string; bytes: number; filename: string; purpose: string; status: string };
    expect(file).toMatchObject({ object: "file", bytes: policy.length, filename: "policy.txt", purpose: "user_data", status: "processed" });
    expect(file.id).toMatch(/^file-[0-9a-f-]{36}$/u);

    const content = await app.inject({ method: "GET", url: `/v1/files/${file.id}/content`, headers: as("analyst_l2_india") });
    expect(content.body).toBe(policy.toString());
    expect((await app.inject({ method: "GET", url: `/v1/files/${file.id}`, headers: as("commander_ops") })).statusCode).toBe(404);

    const execute = vi.spyOn(app.platform.queryService, "execute");
    const answer = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: as("analyst_l2_india"),
      payload: {
        model: "federis-secure-mini",
        messages: [{ role: "user", content: [{ type: "text", text: "What is the withdrawal limit?" }, { type: "file", file: { file_id: file.id } }] }]
      }
    });
    expect(answer.statusCode).toBe(200);
    expect((execute.mock.calls.at(-1)![0] as { attachmentEvidence?: unknown }).attachmentEvidence).toEqual([
      { name: "policy.txt", text: "Branch policy: the daily cash withdrawal limit is 5 lakh." }
    ]);

    const someoneElse = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: as("commander_ops"),
      payload: { model: "federis-secure-mini", messages: [{ role: "user", content: [{ type: "text", text: "Read it." }, { type: "file", file: { file_id: file.id } }] }] }
    });
    expect(someoneElse.statusCode).toBe(400);
    expect(someoneElse.json()).toMatchObject({ error: { code: "invalid_file", message: expect.stringContaining("was not found") } });

    expect((await app.inject({ method: "DELETE", url: `/v1/files/${file.id}`, headers: as("analyst_l2_india") })).json()).toEqual({ id: file.id, object: "file", deleted: true });
    expect((await app.inject({ method: "GET", url: `/v1/files/${file.id}`, headers: as("analyst_l2_india") })).statusCode).toBe(404);
  });

  it("sends an uploaded image to a tool turn by file_id, and refuses files whose bytes don't match their type", async () => {
    const image = (await upload("analyst_l2_india", "pixel.png", "image/png", PIXEL)).json() as { id: string };
    const answer = await app.inject({
      method: "POST",
      url: "/v1/responses",
      headers: as("analyst_l2_india"),
      payload: {
        model: "federis-secure-mini",
        tools: [{ type: "function", name: "noop" }],
        input: [{ role: "user", content: [{ type: "input_text", text: "Describe it." }, { type: "input_image", file_id: image.id }] }]
      }
    });
    expect(answer.statusCode).toBe(200);
    const sent = calls.find((call) => call.task === "tools")!.toolConversation!.messages.at(-1)!.content as Array<{ type: string; image_url?: { url: string } }>;
    expect(sent.find((part) => part.type === "image_url")!.image_url!.url).toBe(`data:image/png;base64,${PIXEL.toString("base64")}`);

    const fake = await upload("analyst_l2_india", "fake.png", "image/png", Buffer.from("not really a png"));
    expect(fake.statusCode).toBe(400);
    expect(fake.json()).toMatchObject({ error: { code: "invalid_file" } });
  });

  it("stores responses: GET returns one, previous_response_id continues it, store:false keeps nothing, and DELETE removes it", async () => {
    const first = await app.inject({
      method: "POST",
      url: "/v1/responses",
      headers: as("analyst_l2_india"),
      payload: { model: "federis-secure-mini", instructions: "Answer briefly.", input: "What is KYC?" }
    });
    const firstBody = first.json() as { id: string; output_text: string };
    expect(firstBody.id).toMatch(/^resp_/u);

    const fetched = await app.inject({ method: "GET", url: `/v1/responses/${firstBody.id}`, headers: as("analyst_l2_india") });
    expect(fetched.json()).toMatchObject({ id: firstBody.id, object: "response", output_text: firstBody.output_text });
    expect((await app.inject({ method: "GET", url: `/v1/responses/${firstBody.id}`, headers: as("commander_ops") })).statusCode).toBe(404);

    const followUp = await app.inject({
      method: "POST",
      url: "/v1/responses",
      headers: as("analyst_l2_india"),
      payload: { model: "federis-secure-mini", previous_response_id: firstBody.id, input: "And how often is it renewed?" }
    });
    expect(followUp.statusCode).toBe(200);
    const answerCall = calls.filter((call) => call.task !== "instruction").at(-1)!;
    expect(answerCall.history).toEqual([
      { role: "user", content: "What is KYC?" },
      { role: "assistant", content: firstBody.output_text }
    ]);
    // Instructions don't carry over to the follow-up.
    expect(answerCall.question).not.toContain("Answer briefly.");

    const elsewhere = await app.inject({
      method: "POST",
      url: "/v1/responses",
      headers: as("commander_ops"),
      payload: { model: "federis-secure-mini", previous_response_id: firstBody.id, input: "Continue." }
    });
    expect(elsewhere.statusCode).toBe(404);

    const unstored = (await app.inject({
      method: "POST",
      url: "/v1/responses",
      headers: as("analyst_l2_india"),
      payload: { model: "federis-secure-mini", input: "Not stored.", store: false }
    })).json() as { id: string };
    expect((await app.inject({ method: "GET", url: `/v1/responses/${unstored.id}`, headers: as("analyst_l2_india") })).statusCode).toBe(404);

    expect((await app.inject({ method: "DELETE", url: `/v1/responses/${firstBody.id}`, headers: as("analyst_l2_india") })).json()).toEqual({
      id: firstBody.id,
      object: "response",
      deleted: true
    });
    expect((await app.inject({ method: "GET", url: `/v1/responses/${firstBody.id}`, headers: as("analyst_l2_india") })).statusCode).toBe(404);
  });
});
