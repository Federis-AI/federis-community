import { describe, expect, it } from "vitest";

import type { ComplianceControl } from "../src/lib/api.js";
import { evidenceProblem, expiryInstant, FRAMEWORK_LABEL, STATUS_LABEL, statusTone, summarize } from "../src/lib/compliance.js";

// Compliance controls: how a control's status reads, what a framework's
// controls add up to, and the evidence form.

const control = (overrides: Partial<ComplianceControl>): ComplianceControl =>
  ({ controlId: "SOC2-CC6.1", frameworkId: "SOC2", title: "t", description: "d", category: "c", owner: "o", platformCapabilities: ["RBAC"], status: "NOT_ASSESSED", assessmentNotes: null, assessedBy: null, lastAssessedAt: null, evidenceCount: 0, evidence: [], ...overrides }) as ComplianceControl;

describe("Reading a control", () => {
  it("tones and words every status, including one nobody has recorded", () => {
    expect(statusTone("MET")).toBe("success");
    expect(statusTone("PARTIALLY_MET")).toBe("warning");
    expect(statusTone("NOT_MET")).toBe("danger");
    expect(statusTone("NOT_ASSESSED")).toBe("neutral");
    expect(statusTone("NOT_APPLICABLE")).toBe("neutral");
    expect(STATUS_LABEL.NOT_ASSESSED).toBe("Not assessed");
    expect(FRAMEWORK_LABEL.FEDRAMP).toBe("FedRAMP");
  });
});

describe("Adding controls up", () => {
  it("counts a control nobody assessed as not assessed, never as met, and coverage as 0", () => {
    const summary = summarize([control({}), control({ controlId: "b" })]);
    expect(summary).toMatchObject({ total: 2, assessed: 0, notAssessed: 2, met: 0, coverage: 0, withoutEvidence: 2 });
  });

  it("counts partly met as half, and leaves the not applicable out of coverage", () => {
    const summary = summarize([
      control({ status: "MET", evidenceCount: 1 }),
      control({ status: "PARTIALLY_MET" }),
      control({ status: "NOT_MET" }),
      control({ status: "NOT_APPLICABLE" })
    ]);
    expect(summary).toMatchObject({ met: 1, partiallyMet: 1, notMet: 1, notApplicable: 1, assessed: 4, coverage: 50 });
    expect(summary.withoutEvidence).toBe(2);
  });

  it("does not ask for evidence for a control that does not apply, and is 0 coverage when nothing applies", () => {
    expect(summarize([control({ status: "NOT_APPLICABLE" })])).toMatchObject({ withoutEvidence: 0, coverage: 0 });
    expect(summarize([])).toMatchObject({ total: 0, coverage: 0 });
  });
});

describe("Evidence form", () => {
  it("needs a title, and a link only if it is http or https", () => {
    expect(evidenceProblem({ title: "  ", url: "" })).toBe("Give the evidence a title.");
    expect(evidenceProblem({ title: "x", url: "javascript:alert(1)" })).toBe("A link must start with http:// or https://.");
    expect(evidenceProblem({ title: "x", url: "https://example.com/e.pdf" })).toBeNull();
    expect(evidenceProblem({ title: "x", url: "" })).toBeNull();
  });

  it("runs a valid-until date to the end of that day, and sends nothing for none", () => {
    expect(expiryInstant("2026-12-31")).toBe("2026-12-31T23:59:59.999Z");
    expect(expiryInstant("")).toBeUndefined();
    expect(expiryInstant("not a date")).toBeUndefined();
  });
});
