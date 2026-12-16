import { QueryResponseSchema } from "@federis/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// Regression coverage for a real product bug: the system forced "answer
// only from grounded evidence" onto every non-conversational question, so
// a trained LLM refused to answer things it plainly already knows (what is
// Kubernetes, who is a public figure, general technical/world knowledge)
// any time internal document retrieval — correctly — found nothing
// relevant. These tests exercise the actual QueryService pipeline
// end-to-end (POST /api/query) to confirm general-knowledge questions now
// get answered, while genuinely regulated/internal/time-sensitive topics
// still require real evidence and are refused without it.
describe("general-knowledge questions answer without requiring retrieved evidence", () => {
  let app: ReturnType<typeof createApp>;

  afterEach(async () => {
    await app.close();
  });

  it("answers a general-knowledge question with zero retrieved documents instead of refusing", async () => {
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        // Deliberately "who was" rather than "what is" — the latter also
        // matches an unrelated, pre-existing, over-broad platform-intent
        // classifier (PLATFORM_INTENT_PATTERNS in query-service.ts matches
        // any "what is/are" phrasing, not just platform/guardrail
        // questions) which would take a different bypass branch first and
        // mask what this test is actually checking.
        question: "Who was Alan Turing?",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });

    const body = QueryResponseSchema.parse(response.json());
    expect(body.finalStatus).toBe("ANSWERED");
    expect(body.trace.hallucinationShield.action).toBe("ALLOW");
    expect(body.trace.hallucinationShield.reasons.join(" ")).toMatch(/general-knowledge/i);
    // Must not read as "verified against evidence" — there wasn't any.
    expect(body.trace.hallucinationShield.overallConfidence).toBeLessThan(1);
  });

  it("still requires real evidence for a regulated/financial-rate question and refuses without it", async () => {
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question: "What is the current RBI repo rate?",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });

    const body = QueryResponseSchema.parse(response.json());
    // The seeded in-memory retrieval fixture happens to return a few
    // incidentally low-scoring matches for this question (real citations,
    // not zero) — the point of this test is that even so, the
    // general-knowledge bypass must NOT apply here: a stale trained-in repo
    // rate is exactly the kind of hallucination this system exists to
    // prevent, so this must go through the normal (strict) evidence path
    // and refuse on insufficient evidence coverage.
    expect(body.finalStatus).toBe("REFUSED");
    expect(body.trace.hallucinationShield.reasons.join(" ")).not.toMatch(/general-knowledge/i);
  });

  it("still requires real evidence for a Federis/account-specific question", async () => {
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question: "What is my current account balance?",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });

    const body = QueryResponseSchema.parse(response.json());
    expect(body.trace.hallucinationShield.reasons.join(" ")).not.toMatch(/general-knowledge/i);
  });

  it("prefers real retrieved evidence over the general-knowledge bypass when citations exist", async () => {
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });

    // "Summarize drone activity in the western corridor" matches the seeded
    // in-memory retrieval fixture used elsewhere in this test suite
    // (see semantic-cache.e2e.test.ts) and returns real citations — the
    // general-knowledge bypass must not override a real grounded answer.
    const response = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question: "Summarize drone activity in the western corridor.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });

    const body = QueryResponseSchema.parse(response.json());
    expect(body.trace.retrieval.citations.length).toBeGreaterThan(0);
    expect(body.trace.hallucinationShield.reasons.join(" ")).not.toMatch(/general-knowledge/i);
  });
});
