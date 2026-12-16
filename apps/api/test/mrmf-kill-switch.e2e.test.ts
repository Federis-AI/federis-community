import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";

// RBI MRMF F12 (MRM-097-099): a model whose governance kill switch is thrown
// (productionSuspended) answers on no route, is listed nowhere, and a
// response it is already streaming stops and is withdrawn.

const MODEL = "federis-secure-mini";
const USER = "analyst_l2_india";
const REFUSAL = /suspended by governance kill switch/u;

describe("RBI MRMF kill switch", () => {
  let app: ReturnType<typeof createApp>;
  let answered: string[];

  const setSuspended = async (suspended: boolean, modelId: string = MODEL) => {
    const model = (
      await app.platform.adminRegistry.getModelCatalog()
    ).models.find((entry) => entry.id === modelId)!;
    await app.platform.adminRegistry.upsertModel({
      ...model,
      mrmf: { ...model.mrmf!, productionSuspended: suspended }
    });
  };

  beforeEach(async () => {
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        // A catalog of its own: suspensions must not reach other tests.
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(
          mkdtempSync(join(tmpdir(), "federis-kill-switch-")),
          "approved-models.json"
        ),
        FEDERIS_MRMF_STREAM_RECHECK_INTERVAL_MS: "1"
      }
    });
    await app.ready();
    // The model under test records every answer it is asked for.
    answered = [];
    Object.assign(
      app.platform.queryService as unknown as Record<string, unknown>,
      {
        inferenceProvider: {
          generate: async (input: {
            task?: string;
            requestedModel: string;
            retrieval: { citations: unknown[] };
          }) => {
            if (input.task !== "instruction")
              answered.push(input.requestedModel);
            return {
              provider: "recording-provider",
              model: input.requestedModel,
              answer:
                input.task === "instruction"
                  ? '{"route":"GENERAL_KNOWLEDGE","requires_grounding":false}'
                  : "An answer.",
              confidence: 0.9,
              citations: input.retrieval.citations,
              notes: [],
              latencyMs: 1,
              degraded: false
            };
          }
        }
      }
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  const post = (url: string, payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url, payload });

  it.each([
    [
      "/v1/chat/completions",
      {
        model: MODEL,
        user: USER,
        messages: [{ role: "user", content: "Tell me about rivers." }]
      }
    ],
    [
      "/v1/chat/completions (stream)",
      {
        model: MODEL,
        user: USER,
        stream: true,
        messages: [{ role: "user", content: "Tell me about rivers." }]
      }
    ],
    [
      "/v1/responses",
      { model: MODEL, user: USER, input: "Tell me about rivers." }
    ],
    [
      "/v1/responses (stream)",
      { model: MODEL, user: USER, stream: true, input: "Tell me about rivers." }
    ],
    [
      "/api/query",
      {
        userId: USER,
        question: "Tell me about rivers.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: MODEL
      }
    ]
  ] as const)(
    "a suspended model never answers on %s",
    async (route, payload) => {
      await setSuspended(true);
      const response = await post(route.replace(" (stream)", ""), payload);
      expect(answered).toEqual([]);
      expect(response.body).toMatch(REFUSAL);
    }
  );

  it("a suspended model is not listed, and is again once reactivated", async () => {
    const listed = async (): Promise<string[]> =>
      (await app.inject({ method: "GET", url: "/v1/models" }))
        .json()
        .data.map((model: { id: string }) => model.id);
    const catalogIds = new Set(
      (await app.platform.adminRegistry.getModelCatalog()).models.map(
        (model) => model.id
      )
    );
    const modelId = (await listed()).find((id) => catalogIds.has(id))!;
    await setSuspended(true, modelId);
    expect(await listed()).not.toContain(modelId);
    await setSuspended(false, modelId);
    expect(await listed()).toContain(modelId);
  });

  it("stops a response mid-stream when the model is suspended, withdraws it and closes the upstream stream", async () => {
    let upstreamClosed = false;
    const queryService = app.platform.queryService as unknown as {
      inferenceProvider: Record<string, unknown>;
    };
    queryService.inferenceProvider.generateStream = async function* (input: {
      requestedModel: string;
    }) {
      try {
        yield { done: false, token: "Partial " };
        // The kill switch is thrown while the model is still writing.
        await setSuspended(true);
        await new Promise((resolve) => setTimeout(resolve, 5));
        yield { done: false, token: "answer that must never arrive." };
        yield {
          done: true,
          result: {
            provider: "recording-provider",
            model: input.requestedModel,
            answer: "never",
            confidence: 0.9,
            citations: [],
            notes: [],
            latencyMs: 1,
            degraded: false
          }
        };
      } finally {
        upstreamClosed = true;
      }
    };

    const events = [];
    for await (const event of app.platform.queryService.executeStream({
      userId: USER,
      question: "Tell me about rivers.",
      targetRegion: "IN",
      requestedClassification: "SECRET",
      requestedModel: MODEL
    })) {
      events.push(event);
    }

    expect(
      events
        .filter((event) => event.type === "token")
        .map((event) => (event as { token: string }).token)
    ).toEqual(["Partial "]);
    expect(events.at(-1)).toMatchObject({
      type: "error",
      errorCode: "FEDERIS-4016",
      retract: true
    });
    expect(upstreamClosed).toBe(true);
  });
});
