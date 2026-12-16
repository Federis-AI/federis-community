import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// The final-output policy check used the answer as the request context's
// question, whose minimum length (a rule for user input) failed every reply
// under 5 characters with a 500.
describe("short answers", () => {
  let app: ReturnType<typeof createApp>;
  afterEach(async () => app.close());

  it.each(["Red", "Yes", "42", `A long report. ${"Branch deposits rose steadily across the quarter. ".repeat(100)}`])("delivers the answer %#", async (answer) => {
    app = createApp({ config: { FEDERIS_CONTROL_PLANE_STORE_MODE: "file", FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true" } });
    await app.ready();
    Object.assign(app.platform.queryService as unknown as Record<string, unknown>, {
      inferenceProvider: {
        generate: async (input: { task?: string; requestedModel: string; retrieval: { citations: unknown[] } }) => ({
          provider: "recording-provider",
          model: input.requestedModel,
          answer: input.task === "instruction" ? '{"route":"GENERAL_KNOWLEDGE","requires_grounding":false}' : answer,
          confidence: 0.9,
          citations: input.retrieval.citations,
          notes: [],
          latencyMs: 1,
          degraded: false
        })
      }
    });
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "x-federis-user-id": "analyst_l2_india" },
      payload: { model: "federis-secure-mini", messages: [{ role: "user", content: "Answer in one word, please." }] }
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().choices[0].message.content.trim()).toBe(answer.trim());
  });
});
