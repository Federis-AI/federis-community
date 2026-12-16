import { isRealIdentity, sameIdentity } from "./independence.js";

// RBI MRMF §§46-51 (finding F07): third-party models. Vendor due diligence
// counts only once an independent reviewer has accepted the submitted
// evidence on every dimension the guidance names, and only until the review
// expires. Enhanced oversight applies at every tier (§46(ii)), and a
// provider that discloses too little about its model (§51) cannot have its
// explainability control relaxed.

/** §§47-48: what the review covers. Each is a yes/no finding on the evidence. */
export const VENDOR_DUE_DILIGENCE_DIMENSIONS = [
  /** §47(i): the provider's credibility and track record. */
  "providerCredibility",
  /** §47(ii): the model's methodology is understood. */
  "methodology",
  /** §47(iii): its known limitations and intended use. */
  "limitations",
  /** §47(iv): suitability of its training data for the RE's use. */
  "dataSuitability",
  /** §48: the RE's rights to the documentation it needs. */
  "documentationRights",
  /** §48: the RE's own right to audit the provider. */
  "auditRightsRe",
  /** §48: the supervisor's right to audit the provider. */
  "auditRightsSupervisor",
  /** §50: continuity and exit if the provider fails or is replaced. */
  "continuityExit"
] as const;
export type VendorDueDiligenceDimension =
  (typeof VENDOR_DUE_DILIGENCE_DIMENSIONS)[number];

export type ProviderTransparency = "ADEQUATE" | "LIMITED" | "OPAQUE";

export type VendorDueDiligencePolicy = {
  origins: readonly string[];
  maxValidityDays: number;
};

export type ThirdPartyState = {
  origin: string;
  vendorDueDiligenceStatus: string;
  vendorDueDiligenceExpiresAt?: string | null;
  contractualAuditRights: boolean;
  supervisorAuditRights?: boolean;
  exitStrategyDocumented: boolean;
  providerTransparency?: ProviderTransparency | null;
};

export const isThirdParty = (
  origin: string,
  policy: Pick<VendorDueDiligencePolicy, "origins">
): boolean => policy.origins.includes(origin);

export type VendorDueDiligenceGap = {
  /**
   * REVIEW / AUDIT_RIGHTS / EXIT have always blocked a third-party model;
   * EXPIRED and SUPERVISOR_AUDIT_RIGHTS are the §48/§47 additions that
   * follow FEDERIS_MRMF_GATE_MODE.
   */
  code:
    "REVIEW" | "AUDIT_RIGHTS" | "EXIT" | "EXPIRED" | "SUPERVISOR_AUDIT_RIGHTS";
  message: string;
};

/** REVIEW, AUDIT_RIGHTS and EXIT block unconditionally; the others follow the gate mode. */
export const isUnconditionalVendorGap = (gap: VendorDueDiligenceGap): boolean =>
  gap.code === "REVIEW" || gap.code === "AUDIT_RIGHTS" || gap.code === "EXIT";

/** What a third-party model still lacks; empty when complete or not third-party. */
export const vendorDueDiligenceGaps = (
  state: ThirdPartyState,
  policy: VendorDueDiligencePolicy,
  now: Date
): VendorDueDiligenceGap[] => {
  if (!isThirdParty(state.origin, policy)) return [];
  const gaps: VendorDueDiligenceGap[] = [];
  if (state.vendorDueDiligenceStatus !== "PASS") {
    gaps.push({
      code: "REVIEW",
      message: `vendor due diligence is ${state.vendorDueDiligenceStatus}, not an accepted independent review`
    });
  } else if (
    !state.vendorDueDiligenceExpiresAt ||
    new Date(state.vendorDueDiligenceExpiresAt).getTime() <= now.getTime()
  ) {
    gaps.push({
      code: "EXPIRED",
      message:
        "the vendor due-diligence review has expired; a fresh review is required"
    });
  }
  if (!state.contractualAuditRights)
    gaps.push({
      code: "AUDIT_RIGHTS",
      message: "no contractual audit rights for the RE"
    });
  if (!state.supervisorAuditRights)
    gaps.push({
      code: "SUPERVISOR_AUDIT_RIGHTS",
      message: "no audit rights for the supervisor (§48)"
    });
  if (!state.exitStrategyDocumented)
    gaps.push({
      code: "EXIT",
      message: "no documented continuity and exit strategy"
    });
  return gaps;
};

/** §51: an unreviewed third-party provider is LIMITED until shown otherwise; an internal model is ADEQUATE. */
export const effectiveProviderTransparency = (
  state: Pick<ThirdPartyState, "origin" | "providerTransparency">,
  policy: Pick<VendorDueDiligencePolicy, "origins">
): ProviderTransparency =>
  state.providerTransparency ??
  (isThirdParty(state.origin, policy) ? "LIMITED" : "ADEQUATE");

export type VendorDueDiligenceReview = {
  decision: "PASS" | "FAIL";
  dimensions: Record<VendorDueDiligenceDimension, boolean>;
  providerTransparency: ProviderTransparency;
  expiresAt: string;
  reviewerId: string;
  /** Who submitted the evidence being reviewed. */
  submitterIds: readonly string[];
  /** Who owns or asked for the model. */
  requesterIds: readonly string[];
};

/**
 * Why a review cannot be recorded: a reviewer reviewing their own
 * submission or their own model, a PASS with any dimension unmet or with no
 * evidence, or an expiry outside (now, now + maxValidityDays].
 */
export const evaluateVendorDueDiligenceReview = (
  review: VendorDueDiligenceReview,
  evidenceCount: number,
  policy: VendorDueDiligencePolicy,
  now: Date
): string[] => {
  const errors: string[] = [];
  if (!isRealIdentity(review.reviewerId))
    errors.push("the reviewer must be an identified user");
  if (review.submitterIds.some((id) => sameIdentity(id, review.reviewerId))) {
    errors.push(
      "the reviewer submitted evidence under review; the review must be independent"
    );
  }
  if (review.requesterIds.some((id) => sameIdentity(id, review.reviewerId))) {
    errors.push(
      "the reviewer owns or requested this model; the review must be independent"
    );
  }
  const expiresAt = new Date(review.expiresAt).getTime();
  const latest = now.getTime() + policy.maxValidityDays * 86_400_000;
  if (
    Number.isNaN(expiresAt) ||
    expiresAt <= now.getTime() ||
    expiresAt > latest
  ) {
    errors.push(
      `expiresAt must be after now and within ${policy.maxValidityDays} days`
    );
  }
  if (review.decision === "PASS") {
    if (evidenceCount === 0)
      errors.push("a PASS needs at least one evidence document under review");
    const unmet = VENDOR_DUE_DILIGENCE_DIMENSIONS.filter(
      (dimension) => !review.dimensions[dimension]
    );
    if (unmet.length > 0)
      errors.push(
        `a PASS needs every dimension met; unmet: ${unmet.join(", ")}`
      );
  }
  return errors;
};

/** The catalog fields a recorded review sets. */
export const vendorDueDiligenceFields = (
  review: VendorDueDiligenceReview,
  reviewedAt: Date
) => ({
  vendorDueDiligenceStatus: review.decision,
  contractualAuditRights: review.dimensions.auditRightsRe,
  supervisorAuditRights: review.dimensions.auditRightsSupervisor,
  exitStrategyDocumented: review.dimensions.continuityExit,
  providerTransparency: review.providerTransparency,
  vendorDueDiligenceReviewedBy: review.reviewerId,
  vendorDueDiligenceReviewedAt: reviewedAt.toISOString(),
  vendorDueDiligenceExpiresAt: new Date(review.expiresAt).toISOString()
});

export type OversightReason = "HIGH_RISK" | "THIRD_PARTY" | "OPAQUE_PROVIDER";

/**
 * §12(3), §46(ii), §51: why a model is in the committee's oversight queue —
 * a HIGH/CRITICAL model or any third-party model without committee approval,
 * and any provider that is not adequately transparent.
 */
export const oversightReasons = (
  state: ThirdPartyState & {
    highRisk: boolean;
    oversightApprovalStatus: string;
  },
  policy: Pick<VendorDueDiligencePolicy, "origins">
): OversightReason[] => {
  const reasons: OversightReason[] = [];
  const unapproved = state.oversightApprovalStatus !== "APPROVED";
  if (state.highRisk && unapproved) reasons.push("HIGH_RISK");
  if (isThirdParty(state.origin, policy) && unapproved)
    reasons.push("THIRD_PARTY");
  if (effectiveProviderTransparency(state, policy) !== "ADEQUATE")
    reasons.push("OPAQUE_PROVIDER");
  return reasons;
};
