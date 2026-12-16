import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import {
  mayHoldAnswers,
  reviewHoldReason,
  strictestOversight,
  type UseCaseOversight
} from "../src/domain/mrmf/policy/index.js";
import { getMrmfRuntimeGate } from "../src/infrastructure/mrmf-runtime-gate.js";
import type { HoldInput } from "../src/infrastructure/repositories/response-review-repository.js";

// RBI MRMF §§60-61 (F12): under a human-in-the-loop use case an answer is
// held for a reviewer instead of being returned (and never streamed first).
// The review case lifecycle is covered in mrmf-review-hold.postgres.test.ts.
// BDD: bdd-specs/mrmf/human-oversight.feature.

const useCase = (
  overrides: Partial<UseCaseOversight> = {}
): UseCaseOversight => ({
  useCaseId: "11111111-1111-4111-8111-111111111111",
  humanOversightMode: "HUMAN_ON_LOOP",
  decisionType: "ADVISORY",
  confirmationRequired: false,
  ...overrides
});

describe("review hold rules", () => {
  it("holds every answer of a use case that requires confirmation", () => {
    expect(
      reviewHoldReason(useCase({ confirmationRequired: true }), 0.99, 0.7)
    ).toMatch(/confirm every answer/u);
  });

  it("under human-in-the-loop, holds determinative or low-confidence answers only", () => {
    const inLoop = useCase({ humanOversightMode: "HUMAN_IN_LOOP" });
    expect(
      reviewHoldReason({ ...inLoop, decisionType: "DETERMINATIVE" }, 0.99, 0.7)
    ).toMatch(/determinative/u);
    expect(reviewHoldReason(inLoop, 0.6, 0.7)).toMatch(
      /0\.60 is below the review threshold 0\.7/u
    );
    expect(reviewHoldReason(inLoop, 0.7, 0.7)).toBeNull();
  });

  it("never holds on-the-loop or in-command answers, or a model without use cases", () => {
    expect(reviewHoldReason(useCase(), 0.1, 0.7)).toBeNull();
    expect(
      reviewHoldReason(
        useCase({
          humanOversightMode: "HUMAN_IN_COMMAND",
          decisionType: "DETERMINATIVE"
        }),
        0.1,
        0.7
      )
    ).toBeNull();
    expect(reviewHoldReason(null, 0.1, 0.7)).toBeNull();
  });

  it("the strictest of a model's use cases governs", () => {
    const advisory = useCase({ useCaseId: "a" });
    const inLoop = useCase({
      useCaseId: "b",
      humanOversightMode: "HUMAN_IN_LOOP"
    });
    const confirmed = useCase({ useCaseId: "c", confirmationRequired: true });
    expect(strictestOversight([advisory, inLoop])?.useCaseId).toBe("b");
    expect(strictestOversight([inLoop, confirmed, advisory])?.useCaseId).toBe(
      "c"
    );
    expect(strictestOversight([])).toBeNull();
    expect(mayHoldAnswers(inLoop)).toBe(true);
    expect(mayHoldAnswers(advisory)).toBe(false);
  });
});

describe("answers held for review in the query pipeline", () => {
  const MODEL = "federis-secure-mini";
  let app: ReturnType<typeof createApp>;
  let held: HoldInput[];
  let sampled: string[];

  const governedBy = (oversight: UseCaseOversight | null) => {
    held = [];
    sampled = [];
    Object.assign(
      app.platform.queryService as unknown as Record<string, unknown>,
      {
        responseReview: {
          oversightFor: async () => ({
            modelId: "22222222-2222-4222-8222-222222222222",
            oversight
          }),
          sample: async (_tenantId: string, input: { requestId: string }) => {
          sampled.push(input.requestId);
          return true;
        },
        hold: async (_tenantId: string, input: HoldInput) => {
            held.push(input);
            return {
              id: "33333333-3333-4333-8333-333333333333",
              dueDate: new Date(Date.now() + input.slaHours * 3_600_000)
            };
          }
        }
      }
    );
  };

  beforeEach(async () => {
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(
          mkdtempSync(join(tmpdir(), "federis-review-hold-")),
          "approved-models.json"
        )
      }
    });
    await app.ready();
    Object.assign(
      app.platform.queryService as unknown as Record<string, unknown>,
      {
        inferenceProvider: {
          generate: async (input: {
            task?: string;
            requestedModel: string;
            retrieval: { citations: unknown[] };
          }) => ({
            provider: "recording-provider",
            model: input.requestedModel,
            answer:
              input.task === "instruction"
                ? '{"route":"GENERAL_KNOWLEDGE","requires_grounding":false}'
                : "Approve the application.",
            confidence: 0.9,
            citations: input.retrieval.citations,
            notes: [],
            latencyMs: 1,
            degraded: false
          }),
          generateStream: async function* (input: { requestedModel: string }) {
            yield { done: false, token: "Approve " };
            yield {
              done: true,
              result: {
                provider: "recording-provider",
                model: input.requestedModel,
                answer: "Approve the application.",
                confidence: 0.9,
                citations: [],
                notes: [],
                latencyMs: 1,
                degraded: false
              }
            };
          }
        }
      }
    );
  });

  afterEach(async () => {
    await app.close();
  });

  const ask = () =>
    app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question: "Should this loan be approved?",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: MODEL
      }
    });

  it("holds a determinative human-in-the-loop answer: the response carries the case, never the answer", async () => {
    governedBy(
      useCase({
        humanOversightMode: "HUMAN_IN_LOOP",
        decisionType: "DETERMINATIVE"
      })
    );
    const response = await ask();
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.finalStatus).toBe("HELD_FOR_REVIEW");
    expect(body.finalAnswer).not.toContain("Approve");
    expect(body.trace.reviewHold).toMatchObject({
      reviewCaseId: "33333333-3333-4333-8333-333333333333",
      reason: expect.stringMatching(/determinative/u)
    });
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      catalogModelId: MODEL,
      requesterId: "analyst_l2_india"
    });
    expect(held[0]!.answer).toBeTruthy();
    expect(
      body.auditEvents.some(
        (event: { type: string }) => event.type === "answer_held_for_review"
      )
    ).toBe(true);
  });

  it("returns the answer when the use case leaves oversight on the loop", async () => {
    governedBy(useCase());
    const body = (await ask()).json();
    expect(body.finalStatus).toBe("ANSWERED");
    expect(body.trace.reviewHold).toBeUndefined();
    expect(held).toEqual([]);
    // A released answer is offered for after-the-fact sampling at its tier's rate (§§60-61).
    const model = (await app.platform.adminRegistry.getModelCatalog()).models.find((entry) => entry.id === MODEL)!;
    const rate = getMrmfRuntimeGate().tierControlsFor("t", model.mrmf?.riskTier).outputReviewSamplingRate;
    expect(sampled).toEqual(rate > 0 ? [body.requestId] : []);
  });

  it("does not stream an answer that may be held", async () => {
    governedBy(
      useCase({
        humanOversightMode: "HUMAN_IN_LOOP",
        decisionType: "DETERMINATIVE"
      })
    );
    const events = [];
    for await (const event of app.platform.queryService.executeStream({
      userId: "analyst_l2_india",
      question: "Should this loan be approved?",
      targetRegion: "IN",
      requestedClassification: "SECRET",
      requestedModel: MODEL
    })) {
      events.push(event);
    }
    expect(events.filter((event) => event.type === "token")).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      type: "done",
      response: { finalStatus: "HELD_FOR_REVIEW" }
    });
  });
});
