import { describe, expect, it, vi } from "vitest";

import {
  DeterministicHallucinationShield,
  DisabledHallucinationShield,
  HttpHallucinationShield
} from "../src/infrastructure/hallucination-shield.js";

const shield = new DeterministicHallucinationShield();

describe("DeterministicHallucinationShield", () => {
  it("allows grounded claims with supporting citations", () => {
    const decision = shield.assess({
      answer:
        "Grounded assessment: Drone Activity Report - Western Air Corridor indicates three low-altitude drone signatures were observed near the western training corridor.",
      retrieval: {
        query: "Summarize drone activity in the western corridor.",
        documents: [
          {
            id: "doc_in_drone_001",
            title: "Drone Activity Report - Western Air Corridor",
            body: "Between 02:10 and 02:40 IST, three low-altitude drone signatures were observed near the western training corridor.",
            region: "IN",
            classification: "SECRET",
            department: "Air Surveillance Directorate",
            sourceType: "INTELLIGENCE_NOTE",
            createdAt: "2026-04-18T06:30:00.000Z",
            tags: ["drone", "western corridor"],
            reliabilityScore: 0.92
          }
        ],
        citations: [
          {
            documentId: "doc_in_drone_001",
            title: "Drone Activity Report - Western Air Corridor",
            excerpt:
              "Between 02:10 and 02:40 IST, three low-altitude drone signatures were observed near the western training corridor.",
            region: "IN",
            classification: "SECRET",
            score: 0.91
          }
        ],
        reasoning: ["Retrieved 1 grounded document."],
        searchedRegions: ["IN"],
        excludedDocumentIds: [],
        evidenceScore: 0.91
      }
    });

    expect(decision.action).toBe("ALLOW");
    expect(decision.explainability[0]?.supportLevel).toBe("SUPPORTED");
  });

  it("refuses unsupported claims that cannot be linked to retrieval evidence", () => {
    const decision = shield.assess({
      answer:
        "Cross-theater linkage confirms the same drone formation already crossed EU sectors last night.",
      retrieval: {
        query: "Provide governance review.",
        documents: [
          {
            id: "doc_us_brief_001",
            title: "Pacific ISR Situation Brief",
            body: "Coalition ISR posture in the Pacific theater remained elevated after anomalous maritime drone traffic.",
            region: "US",
            classification: "SECRET",
            department: "Coalition Intelligence Cell",
            sourceType: "INCIDENT_SUMMARY",
            createdAt: "2026-04-19T03:45:00.000Z",
            tags: ["pacific", "drone", "maritime"],
            reliabilityScore: 0.9
          }
        ],
        citations: [
          {
            documentId: "doc_us_brief_001",
            title: "Pacific ISR Situation Brief",
            excerpt:
              "Coalition ISR posture in the Pacific theater remained elevated after anomalous maritime drone traffic.",
            region: "US",
            classification: "SECRET",
            score: 0.82
          }
        ],
        reasoning: ["Retrieved 1 grounded document."],
        searchedRegions: ["US"],
        excludedDocumentIds: [],
        evidenceScore: 0.82
      }
    });

    expect(decision.action).toBe("REFUSE");
    expect(decision.unsupportedClaims.length).toBeGreaterThan(0);
    expect(decision.explainability[0]?.supportLevel).toBe("UNSUPPORTED");
  });

  it("allows supported paraphrases that use operational synonyms", () => {
    const decision = shield.assess({
      answer:
        "Grounded assessment: UAV tracks were detected in the western training sector.",
      retrieval: {
        query: "Summarize drone activity in the western corridor.",
        documents: [
          {
            id: "doc_in_drone_001",
            title: "Drone Activity Report - Western Air Corridor",
            body: "Three low-altitude drone signatures were observed near the western training corridor.",
            region: "IN",
            classification: "SECRET",
            department: "Air Surveillance Directorate",
            sourceType: "INTELLIGENCE_NOTE",
            createdAt: "2026-04-18T06:30:00.000Z",
            tags: ["drone", "western corridor"],
            reliabilityScore: 0.92
          }
        ],
        citations: [
          {
            documentId: "doc_in_drone_001",
            title: "Drone Activity Report - Western Air Corridor",
            excerpt:
              "Three low-altitude drone signatures were observed near the western training corridor.",
            region: "IN",
            classification: "SECRET",
            score: 0.91
          }
        ],
        reasoning: ["Retrieved 1 grounded document."],
        searchedRegions: ["IN"],
        excludedDocumentIds: [],
        evidenceScore: 0.91
      }
    });

    expect(decision.action).toBe("ALLOW");
    expect(decision.explainability[0]?.supportLevel).toBe("SUPPORTED");
  });

  it("refuses numeric claims that contradict retrieved evidence", () => {
    const decision = shield.assess({
      answer:
        "Grounded assessment: 4 low-altitude drone signatures were observed near the western training corridor.",
      retrieval: {
        query: "Summarize drone activity in the western corridor.",
        documents: [
          {
            id: "doc_in_drone_001",
            title: "Drone Activity Report - Western Air Corridor",
            body: "3 low-altitude drone signatures were observed near the western training corridor.",
            region: "IN",
            classification: "SECRET",
            department: "Air Surveillance Directorate",
            sourceType: "INTELLIGENCE_NOTE",
            createdAt: "2026-04-18T06:30:00.000Z",
            tags: ["drone", "western corridor"],
            reliabilityScore: 0.92
          }
        ],
        citations: [
          {
            documentId: "doc_in_drone_001",
            title: "Drone Activity Report - Western Air Corridor",
            excerpt:
              "3 low-altitude drone signatures were observed near the western training corridor.",
            region: "IN",
            classification: "SECRET",
            score: 0.91
          }
        ],
        reasoning: ["Retrieved 1 grounded document."],
        searchedRegions: ["IN"],
        excludedDocumentIds: [],
        evidenceScore: 0.91
      }
    });

    expect(decision.action).toBe("REFUSE");
    expect(decision.unsupportedClaims[0]).toContain("4 low-altitude");
  });

  it("can delegate calibrated verification to an external HTTP verifier", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            result: {
              action: "ALLOW",
              reasons: ["External verifier calibrated the evidence score."],
              overallConfidence: 0.93,
              supportThreshold: 0.7,
              unsupportedClaims: [],
              explainability: []
            }
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        )
    );
    const externalShield = new HttpHallucinationShield({
      endpoint: "http://verifier.guardrails.svc.cluster.local/v1/assess",
      timeoutMs: 1_000,
      fetcher,
      fallback: shield,
      apiKey: "verifier-token"
    });

    const decision = await externalShield.assess({
      answer: "Grounded assessment: UAV tracks were detected.",
      retrieval: {
        query: "Summarize drone activity.",
        documents: [],
        citations: [],
        reasoning: [],
        searchedRegions: ["IN"],
        excludedDocumentIds: [],
        evidenceScore: 0.9
      }
    });

    expect(decision.action).toBe("ALLOW");
    expect(decision.overallConfidence).toBe(0.93);
    expect(fetcher).toHaveBeenCalledWith(
      "http://verifier.guardrails.svc.cluster.local/v1/assess",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer verifier-token"
        })
      })
    );
  });

  it("fails closed when an external verifier is selected but unavailable", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ invalid: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
    );
    const externalShield = new HttpHallucinationShield({
      endpoint: "http://verifier.guardrails.svc.cluster.local/v1/assess",
      timeoutMs: 1_000,
      fetcher,
      fallback: shield,
      failClosed: true
    });

    const decision = await externalShield.assess({
      answer: "Grounded assessment: UAV tracks were detected.",
      retrieval: {
        query: "Summarize drone activity.",
        documents: [],
        citations: [],
        reasoning: [],
        searchedRegions: ["IN"],
        excludedDocumentIds: [],
        evidenceScore: 0.9
      }
    });

    expect(decision.action).toBe("REFUSE");
    expect(decision.reasons.some((reason) => reason.includes("failed closed"))).toBe(true);
    expect(decision.unsupportedClaims).toContain(
      "[EXTERNAL_VERIFIER_UNAVAILABLE]"
    );
  });
});

describe("DisabledHallucinationShield — diagnostic bypass", () => {
  const disabledShield = new DisabledHallucinationShield();

  it("allows an answer through unconditionally, even with zero retrieval evidence", () => {
    const decision = disabledShield.assess({
      answer: "The supplied evidence is insufficient to answer what tasks I can do.",
      retrieval: {
        query: "what are the tasks you can do?",
        documents: [],
        citations: [],
        reasoning: [],
        searchedRegions: ["IN"],
        excludedDocumentIds: [],
        evidenceScore: 0
      }
    });

    expect(decision.action).toBe("ALLOW");
    expect(decision.unsupportedClaims).toEqual([]);
  });

  it("says plainly, in the audit-visible reasons, that no verification occurred", () => {
    const decision = disabledShield.assess({
      answer: "anything",
      retrieval: {
        query: "q",
        documents: [],
        citations: [],
        reasoning: [],
        searchedRegions: [],
        excludedDocumentIds: [],
        evidenceScore: 0
      }
    });

    expect(decision.reasons.join(" ")).toMatch(/disabled/i);
    expect(decision.reasons.join(" ")).toMatch(/not.*checked|not.*verified/i);
  });

  it("does not report full (1.0) confidence — must not read as 'verified and trusted', and must not suppress automation-bias review", () => {
    const decision = disabledShield.assess({
      answer: "anything",
      retrieval: {
        query: "q",
        documents: [],
        citations: [],
        reasoning: [],
        searchedRegions: [],
        excludedDocumentIds: [],
        evidenceScore: 0
      }
    });

    expect(decision.overallConfidence).toBeLessThan(1);
  });

  it("still refuses via buildSkippedDecision when guardrails already blocked delivery — that's a guardrail decision, not a grounding one", () => {
    const decision = disabledShield.buildSkippedDecision({
      reason: "Hallucination shield was skipped because guardrails already blocked delivery."
    });

    expect(decision.action).toBe("REFUSE");
    expect(decision.reasons).toContain(
      "Hallucination shield was skipped because guardrails already blocked delivery."
    );
  });
});
