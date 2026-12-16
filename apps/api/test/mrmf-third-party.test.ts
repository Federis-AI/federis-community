import {
  ModelMrmfMetadataSchema,
  type ApprovedModelRecord
} from "@federis/contracts";
import { describe, expect, it } from "vitest";

import {
  BASELINE_CONTROL_PROFILE,
  effectiveProviderTransparency,
  evaluateVendorDueDiligenceReview,
  isUnconditionalVendorGap,
  oversightReasons,
  resolveControlProfile,
  VENDOR_DUE_DILIGENCE_DIMENSIONS,
  vendorDueDiligenceFields,
  vendorDueDiligenceGaps,
  type VendorDueDiligenceReview
} from "../src/domain/mrmf/policy/index.js";
import { evaluateModelDeploymentEligibility } from "../src/infrastructure/model-governance.js";

// RBI MRMF §§46-51 (finding F07). BDD: bdd-specs/mrmf/third-party.feature.

const policy = BASELINE_CONTROL_PROFILE.vendorDueDiligence;
const now = new Date("2026-10-19T00:00:00.000Z");
const days = (count: number) =>
  new Date(now.getTime() + count * 86_400_000).toISOString();

const reviewed = {
  origin: "THIRD_PARTY",
  vendorDueDiligenceStatus: "PASS",
  vendorDueDiligenceExpiresAt: days(30),
  contractualAuditRights: true,
  supervisorAuditRights: true,
  exitStrategyDocumented: true
};

const allMet = Object.fromEntries(
  VENDOR_DUE_DILIGENCE_DIMENSIONS.map((dimension) => [dimension, true])
) as VendorDueDiligenceReview["dimensions"];
const review = (
  overrides: Partial<VendorDueDiligenceReview> = {}
): VendorDueDiligenceReview => ({
  decision: "PASS",
  dimensions: allMet,
  providerTransparency: "ADEQUATE",
  expiresAt: days(180),
  reviewerId: "compliance-2",
  submitterIds: ["dev-1"],
  requesterIds: ["owner-1", "dev-1"],
  ...overrides
});

describe("vendor due-diligence gaps", () => {
  it("a reviewed, unexpired third-party model with every right has none", () => {
    expect(vendorDueDiligenceGaps(reviewed, policy, now)).toEqual([]);
  });

  it("does not apply to an internal model", () => {
    expect(
      vendorDueDiligenceGaps(
        {
          ...reviewed,
          origin: "INTERNAL",
          vendorDueDiligenceStatus: "NOT_ASSESSED"
        },
        policy,
        now
      )
    ).toEqual([]);
  });

  it("names each gap; review, RE audit rights and exit always block, expiry and supervisor rights follow the gate mode", () => {
    const gaps = vendorDueDiligenceGaps(
      {
        origin: "HYBRID",
        vendorDueDiligenceStatus: "NOT_ASSESSED",
        contractualAuditRights: false,
        supervisorAuditRights: false,
        exitStrategyDocumented: false
      },
      policy,
      now
    );
    expect(gaps.map((gap) => gap.code)).toEqual([
      "REVIEW",
      "AUDIT_RIGHTS",
      "SUPERVISOR_AUDIT_RIGHTS",
      "EXIT"
    ]);
    expect(
      gaps.filter(isUnconditionalVendorGap).map((gap) => gap.code)
    ).toEqual(["REVIEW", "AUDIT_RIGHTS", "EXIT"]);
  });

  it("an expired or undated PASS is a gap", () => {
    expect(
      vendorDueDiligenceGaps(
        { ...reviewed, vendorDueDiligenceExpiresAt: days(-1) },
        policy,
        now
      ).map((gap) => gap.code)
    ).toEqual(["EXPIRED"]);
    expect(
      vendorDueDiligenceGaps(
        { ...reviewed, vendorDueDiligenceExpiresAt: null },
        policy,
        now
      ).map((gap) => gap.code)
    ).toEqual(["EXPIRED"]);
  });
});

describe("vendor due-diligence review", () => {
  it("an independent, complete review within the profile's validity is accepted", () => {
    expect(evaluateVendorDueDiligenceReview(review(), 1, policy, now)).toEqual(
      []
    );
  });

  it("refuses the evidence submitter or the model's owner/developer as reviewer", () => {
    expect(
      evaluateVendorDueDiligenceReview(
        review({ reviewerId: "DEV-1 " }),
        1,
        policy,
        now
      ).join()
    ).toMatch(/submitted evidence under review/u);
    expect(
      evaluateVendorDueDiligenceReview(
        review({ reviewerId: "owner-1", submitterIds: [] }),
        1,
        policy,
        now
      ).join()
    ).toMatch(/owns or requested/u);
  });

  it("a PASS needs every dimension met and some evidence; a FAIL needs neither", () => {
    expect(
      evaluateVendorDueDiligenceReview(
        review({ dimensions: { ...allMet, continuityExit: false } }),
        1,
        policy,
        now
      ).join()
    ).toMatch(/unmet: continuityExit/u);
    expect(
      evaluateVendorDueDiligenceReview(review(), 0, policy, now).join()
    ).toMatch(/at least one evidence document/u);
    expect(
      evaluateVendorDueDiligenceReview(
        review({
          decision: "FAIL",
          dimensions: { ...allMet, continuityExit: false }
        }),
        0,
        policy,
        now
      )
    ).toEqual([]);
  });

  it("the expiry must be in the future and within maxValidityDays", () => {
    expect(
      evaluateVendorDueDiligenceReview(
        review({ expiresAt: days(0) }),
        1,
        policy,
        now
      )
    ).toHaveLength(1);
    expect(
      evaluateVendorDueDiligenceReview(
        review({ expiresAt: days(policy.maxValidityDays + 1) }),
        1,
        policy,
        now
      )
    ).toHaveLength(1);
    expect(
      evaluateVendorDueDiligenceReview(
        review({ expiresAt: days(policy.maxValidityDays) }),
        1,
        policy,
        now
      )
    ).toEqual([]);
  });

  it("sets audit rights and exit from their dimensions", () => {
    const fields = vendorDueDiligenceFields(
      review({
        dimensions: { ...allMet, auditRightsSupervisor: false },
        decision: "FAIL"
      }),
      now
    );
    expect(fields).toMatchObject({
      vendorDueDiligenceStatus: "FAIL",
      contractualAuditRights: true,
      supervisorAuditRights: false,
      exitStrategyDocumented: true,
      vendorDueDiligenceReviewedBy: "compliance-2",
      vendorDueDiligenceReviewedAt: now.toISOString()
    });
  });
});

describe("provider transparency and the oversight queue", () => {
  it("an unreviewed third-party provider is LIMITED; an internal model is ADEQUATE", () => {
    expect(
      effectiveProviderTransparency({ origin: "THIRD_PARTY" }, policy)
    ).toBe("LIMITED");
    expect(effectiveProviderTransparency({ origin: "INTERNAL" }, policy)).toBe(
      "ADEQUATE"
    );
    expect(
      effectiveProviderTransparency(
        { origin: "VENDOR", providerTransparency: "OPAQUE" },
        policy
      )
    ).toBe("OPAQUE");
  });

  it("lists HIGH models and third-party models of every tier until committee approval, and any non-adequate provider", () => {
    const state = (overrides: Record<string, unknown>) => ({
      ...reviewed,
      highRisk: false,
      oversightApprovalStatus: "NOT_REQUIRED",
      ...overrides
    });
    expect(
      oversightReasons(state({ providerTransparency: "ADEQUATE" }), policy)
    ).toEqual(["THIRD_PARTY"]);
    expect(
      oversightReasons(
        state({
          providerTransparency: "ADEQUATE",
          oversightApprovalStatus: "APPROVED"
        }),
        policy
      )
    ).toEqual([]);
    expect(
      oversightReasons(state({ origin: "INTERNAL", highRisk: true }), policy)
    ).toEqual(["HIGH_RISK"]);
    expect(
      oversightReasons(
        state({
          providerTransparency: "OPAQUE",
          oversightApprovalStatus: "APPROVED"
        }),
        policy
      )
    ).toEqual(["OPAQUE_PROVIDER"]);
  });
});

describe("third-party deployment eligibility", () => {
  const model = (mrmf: Record<string, unknown>): ApprovedModelRecord => ({
    id: "vendor-chat",
    displayName: "Vendor chat",
    status: "APPROVED",
    runtimeTarget: "external_openai",
    providerModelId: "vendor/chat",
    tensorParallelSize: 1,
    pipelineParallelSize: 1,
    minClearance: "SECRET",
    approvedBy: "admin",
    approvedAt: now.toISOString(),
    accessScope: "RESTRICTED",
    notes: [],
    mrmf: ModelMrmfMetadataSchema.parse({
      lifecycleState: "ACTIVE",
      riskTier: "LOW",
      materiality: "LOW",
      complexity: "LOW",
      autonomy: "LOW",
      businessOwner: "owner-1",
      modelDeveloper: "Vendor",
      ...reviewed,
      ...mrmf
    })
  });

  it("an unreviewed third-party model is never eligible, whatever the gate mode", () => {
    for (const gateMode of ["shadow", "enforce"] as const) {
      const result = evaluateModelDeploymentEligibility(
        model({ vendorDueDiligenceStatus: "NOT_ASSESSED" }),
        undefined,
        { gateMode, now }
      );
      expect(result.eligible).toBe(false);
      expect(result.reasons.join()).toMatch(
        /§§47-48: third-party model vendor due diligence is NOT_ASSESSED/u
      );
    }
  });

  it("an expired review or missing supervisor audit rights blocks in enforce mode and is reported in shadow", () => {
    const expired = model({
      vendorDueDiligenceExpiresAt: days(-1),
      supervisorAuditRights: false
    });
    const enforce = evaluateModelDeploymentEligibility(expired, undefined, {
      gateMode: "enforce",
      now
    });
    expect(enforce.eligible).toBe(false);
    expect(enforce.reasons).toEqual(
      expect.arrayContaining([
        "RBI MRMF §§47-48: the vendor due-diligence review has expired; a fresh review is required.",
        "RBI MRMF §§47-48: no audit rights for the supervisor (§48)."
      ])
    );
    const shadow = evaluateModelDeploymentEligibility(expired, undefined, {
      gateMode: "shadow",
      now
    });
    expect(shadow.eligible).toBe(true);
    expect(shadow.shadowDenials).toHaveLength(2);
  });

  describe("§51: explainability floor by provider transparency", () => {
    const relaxed = resolveControlProfile({
      byTier: { LOW: { explainability: "INFORMATIONAL" } }
    });
    const failing = {
      explainabilityScore: 0.3,
      explainabilityThresholdOverride: 0.5
    };
    const watching = {
      explainabilityScore: 0.6,
      explainabilityThresholdOverride: null
    };
    const eligible = (mrmf: Record<string, unknown>) =>
      evaluateModelDeploymentEligibility(model(mrmf), undefined, {
        gateMode: "enforce",
        profile: relaxed,
        now
      }).eligible;

    it.each([
      ["ADEQUATE", failing, true],
      ["LIMITED", failing, false],
      ["LIMITED", watching, true],
      ["OPAQUE", watching, false]
    ] as const)(
      "%s provider, explainability %o: eligible %s",
      (transparency, explainability, expected) => {
        expect(
          eligible({ providerTransparency: transparency, ...explainability })
        ).toBe(expected);
      }
    );
  });
});
