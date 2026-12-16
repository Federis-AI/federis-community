import { describe, expect, it } from "vitest";

import { isPublicUtilityQuestion } from "../src/routes/chat.js";

// Regression coverage for a real production bug found while investigating why
// a chat question about an ingested, SECRET-classified document ("what are
// the fields in AI Incident Reporting Form?") returned zero retrieved
// evidence even though the document was correctly indexed and matched a raw
// search.
//
// Root cause: PUBLIC_UTILITY_TERMS' generic interrogatives ("what is",
// "what are", "how does", ...) matched the question purely on its grammar,
// regardless of subject. isPublicUtilityQuestion() returning true forces
// requestedClassification down to "PUBLIC" (chat.ts) *even when the caller
// explicitly requested a higher classification*, which collapses the
// retrieval classification filter to PUBLIC-only and silently excludes every
// CONFIDENTIAL/SECRET/TOP_SECRET document — unrelated to tenant/region/
// workspace isolation, and with no visible error.
describe("isPublicUtilityQuestion — internal-document false-positive guard", () => {
  it("does not treat a question naming an internal form/policy/document as public, despite generic interrogative phrasing", () => {
    expect(isPublicUtilityQuestion("what are the fields in AI Incident Reporting Form?")).toBe(false);
    expect(isPublicUtilityQuestion("what is our KYC policy")).toBe(false);
    expect(isPublicUtilityQuestion("how does the loan approval workflow work")).toBe(false);
    expect(isPublicUtilityQuestion("explain the AML compliance framework")).toBe(false);
  });

  it("still treats genuine general-knowledge/utility questions as public", () => {
    expect(isPublicUtilityQuestion("what is the weather in Noida today")).toBe(true);
    expect(isPublicUtilityQuestion("who was Alan Turing")).toBe(true);
    expect(isPublicUtilityQuestion("what is the capital of France")).toBe(true);
    expect(isPublicUtilityQuestion("write a python function to sort a list")).toBe(true);
  });

  it("still blocks anything matching the pre-existing sensitive-banking denylist", () => {
    expect(isPublicUtilityQuestion("what is my account balance")).toBe(false);
    expect(isPublicUtilityQuestion("what is the KYC status for this customer")).toBe(false);
  });
});
