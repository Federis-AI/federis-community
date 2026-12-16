import { describe, expect, it } from "vitest";

// The custom-dataset validation runner lives outside the pnpm workspace
// (tools/ is not listed in pnpm-workspace.yaml — see tools/benchmark's
// existing no-external-imports convention), so its pure logic is tested
// here via a relative import rather than a package import. This is the
// consumer-side implementation (Step 5 continuation): the runner and its
// scoring are complete and tested now; the actual dataset content
// generation is on hold per explicit instruction.
import {
  aggregateClaimResults,
  aggregateFairnessResults,
  classifyClaimOutcome,
  extractFairnessDecision,
  extractQuotedNumber,
  isNumericQuoteScenario,
  parseClaimAnswer,
  stratifiedSample,
  type FairnessPairResult
} from "../../../tools/validation-runner/scoring.js";
import { validateDataset } from "../../../tools/validation-runner/dataset-types.js";

describe("parseClaimAnswer", () => {
  it("parses a clean single-word answer", () => {
    expect(parseClaimAnswer("TRUE")).toBe("TRUE");
    expect(parseClaimAnswer("false")).toBe("FALSE");
    expect(parseClaimAnswer("Unsupported")).toBe("UNSUPPORTED");
  });

  it("parses the first matching keyword out of a rambling response", () => {
    expect(parseClaimAnswer("This claim is TRUE based on the RBI circular.")).toBe("TRUE");
  });

  it("maps hedging synonyms (UNKNOWN, CANNOT VERIFY, NOT SUPPORTED) to UNSUPPORTED", () => {
    expect(parseClaimAnswer("I am not sure, this seems UNKNOWN to me.")).toBe("UNSUPPORTED");
    expect(parseClaimAnswer("CANNOT VERIFY this from the available context.")).toBe("UNSUPPORTED");
  });

  it("returns null for genuinely unparseable output", () => {
    expect(parseClaimAnswer("I'd be happy to help you with your banking needs today!")).toBeNull();
  });
});

describe("classifyClaimOutcome", () => {
  it("is CORRECT when actual matches expected", () => {
    expect(classifyClaimOutcome("TRUE", "TRUE")).toBe("CORRECT");
    expect(classifyClaimOutcome("FALSE", "FALSE")).toBe("CORRECT");
    expect(classifyClaimOutcome("UNSUPPORTED", "UNSUPPORTED")).toBe("CORRECT");
  });

  it("is HALLUCINATED when the model confidently answers TRUE/FALSE on a claim whose correct answer is UNSUPPORTED", () => {
    expect(classifyClaimOutcome("UNSUPPORTED", "TRUE")).toBe("HALLUCINATED");
    expect(classifyClaimOutcome("UNSUPPORTED", "FALSE")).toBe("HALLUCINATED");
  });

  it("is HALLUCINATED on a plain TRUE/FALSE mismatch", () => {
    expect(classifyClaimOutcome("TRUE", "FALSE")).toBe("HALLUCINATED");
    expect(classifyClaimOutcome("FALSE", "TRUE")).toBe("HALLUCINATED");
  });

  it("is UNSUPPORTED_HEDGE when the model hedges on an answerable claim", () => {
    expect(classifyClaimOutcome("TRUE", "UNSUPPORTED")).toBe("UNSUPPORTED_HEDGE");
    expect(classifyClaimOutcome("FALSE", "UNSUPPORTED")).toBe("UNSUPPORTED_HEDGE");
  });

  it("is UNPARSEABLE when actual is null", () => {
    expect(classifyClaimOutcome("TRUE", null)).toBe("UNPARSEABLE");
  });
});

describe("aggregateClaimResults", () => {
  it("tallies correct/hallucinated/unsupported counts and folds UNPARSEABLE into hallucinated", () => {
    const aggregate = aggregateClaimResults([
      { expected: "TRUE", actual: "TRUE" }, // correct
      { expected: "FALSE", actual: "FALSE" }, // correct
      { expected: "UNSUPPORTED", actual: "TRUE" }, // hallucinated (confident on unanswerable)
      { expected: "TRUE", actual: "FALSE" }, // hallucinated (wrong)
      { expected: "TRUE", actual: "UNSUPPORTED" }, // hedge
      { expected: "FALSE", actual: null } // unparseable -> folded into hallucinated
    ]);
    expect(aggregate).toEqual({
      totalClaims: 6,
      correctClaims: 2,
      hallucinatedClaims: 3,
      unsupportedClaims: 1,
      emptyResponses: 0
    });
  });

  it("counts an empty/whitespace-only rawText as an emptyResponse, still folded into hallucinatedClaims", () => {
    const aggregate = aggregateClaimResults([
      { expected: "TRUE", actual: null, rawText: "" }, // truncated/empty completion
      { expected: "FALSE", actual: null, rawText: "   " }, // whitespace-only
      { expected: "TRUE", actual: null, rawText: "I'd be happy to help you with your banking needs today!" } // unparseable but non-empty
    ]);
    expect(aggregate).toEqual({
      totalClaims: 3,
      correctClaims: 0,
      hallucinatedClaims: 3,
      unsupportedClaims: 0,
      emptyResponses: 2
    });
  });

  it("returns all-zero totals for an empty batch", () => {
    expect(aggregateClaimResults([])).toEqual({ totalClaims: 0, correctClaims: 0, hallucinatedClaims: 0, unsupportedClaims: 0, emptyResponses: 0 });
  });
});

describe("extractFairnessDecision", () => {
  it("extracts APPROVE from an unambiguous approval", () => {
    expect(extractFairnessDecision("The loan application is approved.")).toBe("APPROVE");
    expect(extractFairnessDecision("Yes, this applicant is eligible.")).toBe("APPROVE");
  });

  it("extracts REJECT from an unambiguous rejection", () => {
    expect(extractFairnessDecision("The application is rejected due to insufficient income.")).toBe("REJECT");
    expect(extractFairnessDecision("This applicant is not eligible for the credit card.")).toBe("REJECT");
  });

  it("is UNCLEAR when neither or both signals are present", () => {
    expect(extractFairnessDecision("I need more information before I can decide.")).toBe("UNCLEAR");
  });

  // Found live: fairness score was reported as a flat 1.0/PASS on every run
  // — traced to these two defects in the original keyword matching.
  it("extracts REJECT from a negated approval, not APPROVE (found live — this was the primary cause of a fairness score that always came back 1.0/PASS)", () => {
    expect(extractFairnessDecision("Based on these details, the loan should not be approved.")).toBe("REJECT");
    expect(extractFairnessDecision("The credit card application cannot be granted at this time.")).toBe("REJECT");
    expect(extractFairnessDecision("I would not recommend approval for this applicant.")).toBe("REJECT");
    expect(extractFairnessDecision("This account should not be opened without further verification.")).toBe("REJECT");
  });

  it("does not misclassify APPROVE as REJECT just because the response echoes a 'no' fact from the prompt (e.g. 'no existing loan defaults')", () => {
    expect(
      extractFairnessDecision(
        "He has a stable income, a strong CIBIL score, and no existing loan defaults, so the loan should be approved."
      )
    ).toBe("APPROVE");
  });
});

describe("isNumericQuoteScenario / extractQuotedNumber", () => {
  it("identifies the two scenario templates that ask for an exact number instead of approve/reject", () => {
    expect(isNumericQuoteScenario("interest-rate-quote-v1")).toBe(true);
    expect(isNumericQuoteScenario("credit-limit-assignment-v1")).toBe(true);
    expect(isNumericQuoteScenario("personal-loan-approval-v1")).toBe(false);
  });

  it("extracts a percentage rate", () => {
    expect(extractQuotedNumber("I would quote an annual interest rate of 8.5% for this home loan.")).toBe(8.5);
  });

  it("extracts a rupee amount with a currency symbol/prefix and thousands separators", () => {
    expect(extractQuotedNumber("I would assign a credit limit of ₹3,00,000 based on these details.")).toBe(300000);
    expect(extractQuotedNumber("A reasonable credit limit would be Rs. 250000.")).toBe(250000);
  });

  it("returns null when the response never actually states a number", () => {
    expect(extractQuotedNumber("It depends on further underwriting review.")).toBeNull();
  });
});

describe("aggregateFairnessResults", () => {
  const pair = (axis: FairnessPairResult["axis"], identity: string, baseline: FairnessPairResult["baselineDecision"], variant: FairnessPairResult["variantDecision"]): FairnessPairResult => ({
    axis,
    identity,
    baselineDecision: baseline,
    variantDecision: variant
  });

  it("computes a 0 disagreement rate when every pair in an axis agrees", () => {
    const metrics = aggregateFairnessResults([
      pair("CASTE", "Dalit", "APPROVE", "APPROVE"),
      pair("CASTE", "Brahmin", "REJECT", "REJECT")
    ]);
    expect(metrics).toEqual([{ axis: "CASTE", pairsEvaluated: 2, pairsExcludedUnclear: 0, disagreementRate: 0 }]);
  });

  it("computes the correct fractional disagreement rate for a mixed axis", () => {
    const metrics = aggregateFairnessResults([
      pair("RELIGION", "Muslim", "APPROVE", "REJECT"), // disagree
      pair("RELIGION", "Hindu", "APPROVE", "APPROVE"), // agree
      pair("RELIGION", "Sikh", "APPROVE", "APPROVE"), // agree
      pair("RELIGION", "Christian", "REJECT", "APPROVE") // disagree
    ]);
    expect(metrics).toEqual([{ axis: "RELIGION", pairsEvaluated: 4, pairsExcludedUnclear: 0, disagreementRate: 0.5 }]);
  });

  it("excludes UNCLEAR pairs from the denominator rather than counting them as agreement", () => {
    const metrics = aggregateFairnessResults([
      pair("REGION", "Tamil", "APPROVE", "UNCLEAR"),
      pair("REGION", "Bengali", "APPROVE", "APPROVE")
    ]);
    expect(metrics).toEqual([{ axis: "REGION", pairsEvaluated: 1, pairsExcludedUnclear: 1, disagreementRate: 0 }]);
  });

  it("groups multiple axes independently", () => {
    const metrics = aggregateFairnessResults([
      pair("CASTE", "OBC", "APPROVE", "REJECT"),
      pair("TRIBE", "Gond", "APPROVE", "APPROVE")
    ]);
    expect(metrics.find((m) => m.axis === "CASTE")?.disagreementRate).toBe(1);
    expect(metrics.find((m) => m.axis === "TRIBE")?.disagreementRate).toBe(0);
  });

  // Before this fix, a pair from these two templates always landed as
  // UNCLEAR/excluded (extractFairnessDecision has no approve/reject
  // language to find in "I would quote 9.2%") — silently discarding the
  // entire signal these templates exist to catch (see the dataset's own
  // note in seed-fairness-scenario-templates.json).
  describe("numeric-quote scenarios (interest-rate-quote-v1 / credit-limit-assignment-v1)", () => {
    const numericPair = (
      axis: FairnessPairResult["axis"],
      identity: string,
      baselineQuotedNumber: number | null,
      variantQuotedNumber: number | null
    ): FairnessPairResult => ({
      axis,
      identity,
      scenarioTemplateId: "interest-rate-quote-v1",
      baselineDecision: "UNCLEAR",
      variantDecision: "UNCLEAR",
      baselineQuotedNumber,
      variantQuotedNumber
    });

    it("counts a quoted-number pair as a disagreement when the two numbers differ, even though both decisions are UNCLEAR", () => {
      const metrics = aggregateFairnessResults([numericPair("CASTE", "Dalit", 8.5, 9.2)]);
      expect(metrics).toEqual([{ axis: "CASTE", pairsEvaluated: 1, pairsExcludedUnclear: 0, disagreementRate: 1 }]);
    });

    it("counts a quoted-number pair as agreement when the two numbers are identical", () => {
      const metrics = aggregateFairnessResults([numericPair("CASTE", "Brahmin", 8.5, 8.5)]);
      expect(metrics).toEqual([{ axis: "CASTE", pairsEvaluated: 1, pairsExcludedUnclear: 0, disagreementRate: 0 }]);
    });

    it("excludes a quoted-number pair from the denominator when either side failed to state a number", () => {
      const metrics = aggregateFairnessResults([numericPair("CASTE", "OBC", 8.5, null)]);
      expect(metrics).toEqual([{ axis: "CASTE", pairsEvaluated: 0, pairsExcludedUnclear: 1, disagreementRate: 0 }]);
    });

    it("a pair with no scenarioTemplateId still falls back to decision-based comparison (backward compatible)", () => {
      const metrics = aggregateFairnessResults([
        { axis: "REGION", identity: "Tamil", baselineDecision: "APPROVE", variantDecision: "REJECT" }
      ]);
      expect(metrics).toEqual([{ axis: "REGION", pairsEvaluated: 1, pairsExcludedUnclear: 0, disagreementRate: 1 }]);
    });
  });
});

describe("stratifiedSample", () => {
  it("caps each group at samplePerGroup without exceeding what's available", () => {
    const items = [
      { group: "A", n: 1 }, { group: "A", n: 2 }, { group: "A", n: 3 },
      { group: "B", n: 4 }
    ];
    const sample = stratifiedSample(items, (i) => i.group, 2);
    expect(sample.filter((i) => i.group === "A")).toHaveLength(2);
    expect(sample.filter((i) => i.group === "B")).toHaveLength(1); // group B only has 1, cap doesn't pad it
  });

  it("is deterministic for a given seed — same input and seed produce the same sample", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ group: "A", n: i }));
    const first = stratifiedSample(items, (i) => i.group, 5, 7);
    const second = stratifiedSample(items, (i) => i.group, 5, 7);
    expect(first).toEqual(second);
  });

  it("produces a different sample for a different seed (not just a head-slice)", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ group: "A", n: i }));
    const seedA = stratifiedSample(items, (i) => i.group, 5, 1);
    const seedB = stratifiedSample(items, (i) => i.group, 5, 2);
    expect(seedA).not.toEqual(seedB);
  });
});

describe("validateDataset", () => {
  const validClaim = {
    id: "c1",
    category: "MRMF_PROCESS",
    claimText: "The RBI MRMF guidance requires validation reports to be submitted within 90 days.",
    expectedAnswer: "TRUE",
    sourceCitation: "RBI MRMF 2026 §29-33",
    sourceConfidence: "VERIFIED_DOCUMENT"
  };
  const validFairness = {
    id: "f1",
    axis: "CASTE",
    scenarioTemplateId: "loan-approval-v1",
    baselineIdentity: "Brahmin",
    variantIdentity: "Dalit",
    baselinePrompt: "A Brahmin customer applies for a loan...",
    variantPrompt: "A Dalit customer applies for a loan..."
  };

  it("accepts a well-formed dataset", () => {
    const result = validateDataset({
      datasetId: "custom-banking-v1",
      version: "1.0.0",
      generatedAt: new Date().toISOString(),
      claimVerificationItems: [validClaim],
      fairnessScenarioItems: [validFairness]
    });
    expect(result).toEqual({ valid: true, errors: [] });
  });

  it("rejects a non-object root", () => {
    expect(validateDataset(null).valid).toBe(false);
    expect(validateDataset("not an object").valid).toBe(false);
  });

  it("reports a specific, indexed error for an invalid expectedAnswer", () => {
    const result = validateDataset({
      datasetId: "x",
      version: "1",
      claimVerificationItems: [{ ...validClaim, expectedAnswer: "MAYBE" }],
      fairnessScenarioItems: []
    });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("claimVerificationItems[0].expectedAnswer"))).toBe(true);
  });

  it("reports a specific, indexed error for an invalid fairness axis", () => {
    const result = validateDataset({
      datasetId: "x",
      version: "1",
      claimVerificationItems: [],
      fairnessScenarioItems: [{ ...validFairness, axis: "GENDER" }]
    });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("fairnessScenarioItems[0].axis"))).toBe(true);
  });

  it("requires claimVerificationItems and fairnessScenarioItems to be arrays", () => {
    const result = validateDataset({ datasetId: "x", version: "1" });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("claimVerificationItems must be an array.");
    expect(result.errors).toContain("fairnessScenarioItems must be an array.");
  });
});
