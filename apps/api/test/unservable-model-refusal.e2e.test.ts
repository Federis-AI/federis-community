import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// federis-fraud-risk and federis-civic-response are ACTIVE in the bundled
// catalog with runtimeTarget "mock", but no in-process adapter serves them.
// They used to reach generate() and fail with HTTP 500.
// Each is paired with a demo dataset and a user allowed to use it.
const UNSERVED = [
  { model: "federis-fraud-risk", dataset: "banking", user: "admin-fc28dc13" },
  { model: "federis-civic-response", dataset: "home-ministry", user: "mha_response_analyst" }
] as const;

const chat = (app: ReturnType<typeof createApp>, model: string, user: string) =>
  app.inject({
    method: "POST",
    url: "/v1/chat/completions",
    payload: {
      model,
      user,
      messages: [{ role: "user", content: "Summarize UPI fraud controls without exposing customer account numbers." }]
    }
  });

describe("models no inference runtime serves", () => {
  const apps: Array<ReturnType<typeof createApp>> = [];
  const build = (dataset: "banking" | "home-ministry" = "banking") => {
    const app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_DEMO_DATASET: dataset
      }
    });
    apps.push(app);
    return app;
  };

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it.each(UNSERVED)("refuses a chat completion for $model with a governed answer, not a 500", async ({ model, dataset, user }) => {
    const response = await chat(build(dataset), model, user);

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.choices[0].finish_reason).toBe("content_filter");
    expect(body.choices[0].message.content).toContain(`No inference runtime is configured for model ${model}`);
  });

  it("records the refusal as a model governance denial in the audit ledger", async () => {
    const app = build();
    const response = await chat(app, "federis-fraud-risk", "admin-fc28dc13");
    const requestId = response.headers["x-federis-request-id"];

    const mine = (await app.platform.auditVault.listAll()).filter((event) => event.requestId === requestId);
    expect(mine.some((event) => event.type === "model_governance_evaluated" && event.summary === "Model governance denied federis-fraud-risk")).toBe(true);
    expect(mine.some((event) => event.type === "inference_executed")).toBe(false);
    expect(mine.some((event) => event.type === "retrieval_executed")).toBe(false);
  });

  it("leaves models no runtime serves out of GET /v1/models", async () => {
    const app = build();
    const response = await app.inject({ method: "GET", url: "/v1/models?user=admin-fc28dc13" });
    expect(response.statusCode).toBe(200);
    const ids = (response.json().data as Array<{ id: string }>).map((model) => model.id);
    expect(ids).toContain("federis-secure-mini");
    expect(ids).not.toContain("federis-fraud-risk");
  });

  it("still answers a model the mock runtime serves", async () => {
    const response = await chat(build(), "federis-secure-mini", "admin-fc28dc13");

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.content).not.toContain("No inference runtime is configured");
  });
});
