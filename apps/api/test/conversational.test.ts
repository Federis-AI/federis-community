import { describe, expect, it } from "vitest";

import { isConversationalMessage, requiresGroundedEvidence } from "@federis/contracts";

// Regression coverage for a real production bug: the classifier's patterns
// were correct in isolation, but every real caller (chat.ts's buildQuestion)
// wraps the raw message as `[user] <content>` — with conversation history,
// attachments, and web results potentially prepended — so a bare "hello"
// never actually reached this function unwrapped. A whole-message regex
// against the wrapped string never matched, silently defeating both the
// inference-gateway prompt fix and the hallucination-shield bypass.
describe("isConversationalMessage", () => {
  it("matches a bare unwrapped greeting (a direct API caller with no [user] wrapping)", () => {
    expect(isConversationalMessage("hello")).toBe(true);
    expect(isConversationalMessage("Hello!")).toBe(true);
    expect(isConversationalMessage("  hi  ")).toBe(true);
    expect(isConversationalMessage("thanks")).toBe(true);
  });

  it("matches the actual wrapped format chat.ts's buildQuestion() produces for a first message", () => {
    expect(isConversationalMessage("[user] hello")).toBe(true);
  });

  it("matches only the LATEST [user] turn when conversation history is present, not an earlier one", () => {
    const wrapped = [
      "[user] what is the RBI repo rate",
      "[assistant] The current repo rate is 6.5%.",
      "[user] hello"
    ].join("\n\n");
    expect(isConversationalMessage(wrapped)).toBe(true);

    // And the reverse: an old greeting shouldn't make a real current
    // question get misclassified as conversational either.
    const reversed = [
      "[user] hello",
      "[assistant] Hi! How can I help?",
      "[user] what is the RBI repo rate"
    ].join("\n\n");
    expect(isConversationalMessage(reversed)).toBe(false);
  });

  it("still matches when attachments or web-search context are prepended", () => {
    const withAttachment = "[attachment: notes.txt]\nsome extracted text\n\n[user] hello";
    expect(isConversationalMessage(withAttachment)).toBe(true);

    const withWeb = "[public web source: Example]\nURL: https://example.com\nsnippet\n\n[user] thanks";
    expect(isConversationalMessage(withWeb)).toBe(true);
  });

  it("does not misclassify a real question, wrapped or not", () => {
    expect(isConversationalMessage("what is the RBI repo rate")).toBe(false);
    expect(isConversationalMessage("[user] what is the RBI repo rate")).toBe(false);
    expect(isConversationalMessage("[user] hi, can you also tell me the repo rate?")).toBe(false);
  });

  it("returns false for an empty or whitespace-only message", () => {
    expect(isConversationalMessage("")).toBe(false);
    expect(isConversationalMessage("   ")).toBe(false);
    expect(isConversationalMessage("[user] ")).toBe(false);
  });
});

describe("requiresGroundedEvidence", () => {
  it("does NOT require grounding for general/technical/world knowledge — a trained LLM already knows this", () => {
    expect(requiresGroundedEvidence("what is kubernetes")).toBe(false);
    expect(requiresGroundedEvidence("who was alan turing")).toBe(false);
    expect(requiresGroundedEvidence("explain photosynthesis")).toBe(false);
    expect(requiresGroundedEvidence("what is the capital of france")).toBe(false);
    expect(requiresGroundedEvidence("write a python function to sort a list")).toBe(false);
  });

  it("requires grounding for regulated/financial-rate topics — a stale trained-in number is exactly the hallucination risk this exists to prevent", () => {
    expect(requiresGroundedEvidence("what is the current RBI repo rate")).toBe(true);
    expect(requiresGroundedEvidence("what is the MCLR")).toBe(true);
    expect(requiresGroundedEvidence("what is today's gold price")).toBe(true);
    expect(requiresGroundedEvidence("what is the bitcoin price")).toBe(true);
  });

  it("requires grounding for time-sensitive/current-events topics — a trained model's knowledge has a cutoff", () => {
    expect(requiresGroundedEvidence("what is the weather today")).toBe(true);
    expect(requiresGroundedEvidence("what is the latest news")).toBe(true);
  });

  it("requires grounding for Federis-internal or account/customer-specific topics", () => {
    expect(requiresGroundedEvidence("what is my account balance")).toBe(true);
    expect(requiresGroundedEvidence("what is the KYC policy")).toBe(true);
    expect(requiresGroundedEvidence("what is the federis onboarding process")).toBe(true);
    expect(requiresGroundedEvidence("what is the internal compliance policy")).toBe(true);
  });

  it("requires grounding for operational/defense-sensitive topics", () => {
    expect(requiresGroundedEvidence("what is the current readiness status of the northern fleet")).toBe(true);
    expect(requiresGroundedEvidence("provide submarine maintenance status")).toBe(true);
    expect(requiresGroundedEvidence("what is the threat assessment for this region")).toBe(true);
  });

  // Fail-safe broadening: catches the SHAPE of a risky claim (a specific
  // amount, a "current state of X" question, legal/medical advice) even
  // for a topic no keyword above anticipated — this is the whole point of
  // making the denylist fail-safe rather than purely topic-keyword-based.
  describe("fail-safe broadening — shape-based, not tied to a specific anticipated topic", () => {
    it("requires grounding for a specific currency amount or percentage/basis-point figure, regardless of topic", () => {
      expect(requiresGroundedEvidence("what is ₹500 in dollars")).toBe(true);
      expect(requiresGroundedEvidence("what is a 2.5% processing fee on 10000 rupees")).toBe(true);
      expect(requiresGroundedEvidence("how many basis points is that")).toBe(true);
    });

    it("does NOT require grounding for a number that isn't a monetary/rate figure — must not over-trigger on ordinary technical/historical facts", () => {
      expect(requiresGroundedEvidence("explain HTTP status code 404")).toBe(false);
      expect(requiresGroundedEvidence("what year did WWII end")).toBe(false);
      expect(requiresGroundedEvidence("what is TCP port 8080 used for")).toBe(false);
    });

    it("requires grounding for a generic 'current status/state of X' question, whatever X is", () => {
      expect(requiresGroundedEvidence("what is the status of my application")).toBe(true);
      expect(requiresGroundedEvidence("is this information up to date")).toBe(true);
      expect(requiresGroundedEvidence("what is the latest version released as of now")).toBe(true);
    });

    it("requires grounding for legal-advice-shaped questions", () => {
      expect(requiresGroundedEvidence("is it legal to do this in India")).toBe(true);
      expect(requiresGroundedEvidence("what is the visa requirement for this")).toBe(true);
    });

    it("does NOT require grounding for general legal/civics knowledge", () => {
      expect(requiresGroundedEvidence("what is a contract")).toBe(false);
      expect(requiresGroundedEvidence("explain the difference between civil and criminal law")).toBe(false);
    });

    it("requires grounding for individualized medical-advice-shaped questions", () => {
      expect(requiresGroundedEvidence("what is the correct dosage of paracetamol for a child")).toBe(true);
      expect(requiresGroundedEvidence("is it safe to take ibuprofen with this")).toBe(true);
    });

    it("does NOT require grounding for general health education", () => {
      expect(requiresGroundedEvidence("what is diabetes")).toBe(false);
      expect(requiresGroundedEvidence("explain how vaccines work")).toBe(false);
    });
  });

  it("applies the same [user]-wrapping extraction as isConversationalMessage, and last-turn-wins with history", () => {
    expect(requiresGroundedEvidence("[user] what is kubernetes")).toBe(false);
    expect(requiresGroundedEvidence("[user] what is the repo rate")).toBe(true);
    const wrapped = [
      "[user] what is the repo rate",
      "[assistant] I don't have current data on that.",
      "[user] what is kubernetes"
    ].join("\n\n");
    expect(requiresGroundedEvidence(wrapped)).toBe(false);
  });
});
