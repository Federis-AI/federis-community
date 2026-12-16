import { isRealIdentity, sameIdentity } from "./independence.js";

// The institution evidence register (RBI MRMF requirement matrix, "bank
// evidence"): what the bank itself must show for each requirement row. A row
// is satisfied only by evidence an independent reviewer accepted and that has
// not expired; submitted evidence awaits review, expired evidence needs
// renewal, and a row with none is missing.

export type InstitutionEvidenceItemView = {
  reviewStatus: "PENDING_REVIEW" | "ACCEPTED" | "REJECTED";
  validUntil: Date | string | null;
};

export type RequirementEvidenceStatus = "SATISFIED" | "PENDING_REVIEW" | "EXPIRED" | "MISSING";

export const requirementEvidenceStatus = (items: readonly InstitutionEvidenceItemView[], now: Date): RequirementEvidenceStatus => {
  const accepted = items.filter((item) => item.reviewStatus === "ACCEPTED");
  if (accepted.some((item) => item.validUntil !== null && new Date(item.validUntil).getTime() > now.getTime())) return "SATISFIED";
  if (items.some((item) => item.reviewStatus === "PENDING_REVIEW")) return "PENDING_REVIEW";
  return accepted.length > 0 ? "EXPIRED" : "MISSING";
};

/**
 * What is wrong with the expiry of a review, before it is recorded: accepted
 * evidence needs a validUntil in the future; rejected evidence has none.
 */
export const institutionEvidenceExpiryErrors = (
  review: { decision: "ACCEPTED" | "REJECTED"; validUntil?: string | null },
  now: Date
): string[] => {
  if (review.decision === "REJECTED") return review.validUntil ? ["rejected evidence has no validUntil"] : [];
  const until = review.validUntil ? new Date(review.validUntil).getTime() : Number.NaN;
  return Number.isNaN(until) || until <= now.getTime() ? ["accepted evidence needs a validUntil in the future"] : [];
};

/** Why `reviewerId` may not record this review of evidence submitted by `submitterId`; empty when they may. */
export const evaluateInstitutionEvidenceReview = (
  review: { submitterId: string; reviewerId: string; decision: "ACCEPTED" | "REJECTED"; validUntil?: string | null },
  now: Date
): string[] => {
  const errors: string[] = [];
  if (!isRealIdentity(review.reviewerId)) errors.push("the reviewer must be an identified user");
  if (sameIdentity(review.submitterId, review.reviewerId)) errors.push("the submitter cannot review their own evidence");
  if (review.decision === "ACCEPTED") errors.push(...institutionEvidenceExpiryErrors(review, now));
  return errors;
};
