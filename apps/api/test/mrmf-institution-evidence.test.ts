import { describe, expect, it } from "vitest";

import {
  evaluateInstitutionEvidenceReview,
  institutionEvidenceExpiryErrors,
  requirementEvidenceStatus
} from "../src/domain/mrmf/policy/index.js";
import {
  evidenceContentRefusal,
  normalizeContentType,
  parseAllowedEvidenceContentTypes,
  SUPPORTED_EVIDENCE_CONTENT_TYPES
} from "../src/infrastructure/institution-evidence-content.js";
import { BUNDLED_REQUIREMENT_MATRIX, parseRequirementMatrix } from "../src/infrastructure/requirement-matrix.js";

// BDD: bdd-specs/mrmf/institution-evidence.feature.

const now = new Date("2026-10-19T00:00:00Z");
const later = "2027-10-19T00:00:00Z";
const earlier = "2026-01-01T00:00:00Z";

describe("institution evidence register policy", () => {
  it("a row is satisfied only by accepted, unexpired evidence", () => {
    expect(requirementEvidenceStatus([], now)).toBe("MISSING");
    expect(requirementEvidenceStatus([{ reviewStatus: "PENDING_REVIEW", validUntil: null }], now)).toBe("PENDING_REVIEW");
    expect(requirementEvidenceStatus([{ reviewStatus: "REJECTED", validUntil: null }], now)).toBe("MISSING");
    expect(requirementEvidenceStatus([{ reviewStatus: "ACCEPTED", validUntil: earlier }], now)).toBe("EXPIRED");
    expect(
      requirementEvidenceStatus(
        [
          { reviewStatus: "ACCEPTED", validUntil: earlier },
          { reviewStatus: "PENDING_REVIEW", validUntil: null }
        ],
        now
      )
    ).toBe("PENDING_REVIEW");
    expect(
      requirementEvidenceStatus(
        [
          { reviewStatus: "ACCEPTED", validUntil: earlier },
          { reviewStatus: "ACCEPTED", validUntil: later }
        ],
        now
      )
    ).toBe("SATISFIED");
  });

  it("the reviewer is independent of the submitter and acceptance expires", () => {
    const review = { submitterId: "compliance-1", reviewerId: "reviewer-2", decision: "ACCEPTED" as const, validUntil: later };
    expect(evaluateInstitutionEvidenceReview(review, now)).toEqual([]);
    expect(evaluateInstitutionEvidenceReview({ ...review, reviewerId: " Compliance-1 " }, now)).toContain(
      "the submitter cannot review their own evidence"
    );
    expect(evaluateInstitutionEvidenceReview({ ...review, validUntil: earlier }, now)).toHaveLength(1);
    expect(evaluateInstitutionEvidenceReview({ ...review, validUntil: null }, now)).toHaveLength(1);
    expect(evaluateInstitutionEvidenceReview({ ...review, decision: "REJECTED", validUntil: null }, now)).toEqual([]);
    expect(evaluateInstitutionEvidenceReview({ ...review, reviewerId: "Unassigned" }, now)).toContain(
      "the reviewer must be an identified user"
    );
  });

  it("loads the bundled requirement matrix with every row's bank evidence", () => {
    expect(BUNDLED_REQUIREMENT_MATRIX.rows.length).toBeGreaterThan(0);
    for (const id of ["MRM-001", "MRM-011", "MRM-017", "MRM-019", "MRM-065", "MRM-102"]) {
      const row = BUNDLED_REQUIREMENT_MATRIX.rows.find((candidate) => candidate.id === id);
      expect(row?.bankEvidenceRequired).toMatch(/\S/);
    }
  });

  it("refuses an invalid or duplicated matrix", () => {
    expect(() => parseRequirementMatrix({ as_of: "x", rows: [] }, "test")).toThrow(/test is not a valid requirement matrix/);
    const row = { id: "R-1", paragraph: 1, expectation: "E", product_status: "GAP" };
    expect(() => parseRequirementMatrix({ as_of: "x", rows: [row, row] }, "test")).toThrow(/unique/);
    expect(parseRequirementMatrix({ as_of: "x", rows: [row] }, "test").rows[0]).toMatchObject({ id: "R-1", paragraph: "1", bankEvidenceRequired: "" });
  });
});

describe("institution evidence expiry (judged before anything is written)", () => {
  it("accepted evidence needs a validUntil that is a date in the future; rejected evidence has none", () => {
    expect(institutionEvidenceExpiryErrors({ decision: "ACCEPTED", validUntil: later }, now)).toEqual([]);
    expect(institutionEvidenceExpiryErrors({ decision: "ACCEPTED" }, now)).toHaveLength(1);
    expect(institutionEvidenceExpiryErrors({ decision: "ACCEPTED", validUntil: null }, now)).toHaveLength(1);
    expect(institutionEvidenceExpiryErrors({ decision: "ACCEPTED", validUntil: earlier }, now)).toHaveLength(1);
    expect(institutionEvidenceExpiryErrors({ decision: "ACCEPTED", validUntil: now.toISOString() }, now)).toHaveLength(1);
    expect(institutionEvidenceExpiryErrors({ decision: "ACCEPTED", validUntil: "next year" }, now)).toHaveLength(1);
    expect(institutionEvidenceExpiryErrors({ decision: "REJECTED" }, now)).toEqual([]);
    expect(institutionEvidenceExpiryErrors({ decision: "REJECTED", validUntil: later }, now)).toHaveLength(1);
  });
});

describe("institution evidence document types", () => {
  const pdf = Buffer.from("%PDF-1.7\n...");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14]);
  const all = SUPPORTED_EVIDENCE_CONTENT_TYPES;

  it("accepts an allowed type whose bytes are of that type, whatever the case or parameters", () => {
    expect(evidenceContentRefusal("application/pdf", pdf, all)).toBeNull();
    expect(evidenceContentRefusal("Application/PDF; charset=binary", pdf, all)).toBeNull();
    expect(evidenceContentRefusal("image/png", png, all)).toBeNull();
    expect(evidenceContentRefusal("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", zip, all)).toBeNull();
    expect(evidenceContentRefusal("text/csv", Buffer.from("a,b\n1,2\n"), all)).toBeNull();
  });

  it("refuses a type that is not allowed and bytes that are not of the declared type", () => {
    expect(evidenceContentRefusal("image/png", png, ["application/pdf"])).toMatch(/not accepted/);
    expect(evidenceContentRefusal("application/x-msdownload", Buffer.from("MZ"), all)).toMatch(/not accepted/);
    expect(evidenceContentRefusal("application/pdf", png, all)).toMatch(/not a valid PDF/);
    expect(evidenceContentRefusal("image/png", pdf, all)).toMatch(/not a valid PNG/);
    expect(evidenceContentRefusal("text/plain", Buffer.from([0x68, 0x00, 0x69]), all)).toMatch(/not a valid Text/);
    expect(evidenceContentRefusal("text/plain", Buffer.from([0xff, 0xfe, 0xfd]), all)).toMatch(/not a valid Text/);
  });

  it("parses the deployment's allow-list and refuses a type the server cannot check", () => {
    expect(parseAllowedEvidenceContentTypes("application/pdf, IMAGE/PNG ,application/pdf")).toEqual(["application/pdf", "image/png"]);
    expect(() => parseAllowedEvidenceContentTypes("application/pdf,application/zip")).toThrow(/not supported: application\/zip/);
    expect(() => parseAllowedEvidenceContentTypes(" , ")).toThrow(/at least one/);
    expect(normalizeContentType(" Text/Plain ; charset=utf-8")).toBe("text/plain");
  });
});
