import { tierRank, type AnyTier } from "./tiers.js";

// Tier confirmation floor (MRMF §§17-20): a reviewer may confirm a tier at or
// above the calculated one, but never below it unless an approved, time-bound
// RISK_TIER_OVERRIDE exception for this model, granted by someone other than
// the reviewer, is cited. Migration 0121's trigger enforces the same floor.

export const TIER_FLOOR_VIOLATION =
  "confirmed tier cannot be lower than calculated tier without an approved override";

export type TierOverrideException = {
  id: string;
  exceptionType: string;
  status: string;
  expiresAt: string | Date | null;
  approvedById: string | null;
  /** federis_model_exception_approvals.model_id: the catalog or inventory model id. */
  modelId: string;
};

export type TierConfirmationInput = {
  calculatedTier: AnyTier;
  confirmedTier: AnyTier;
  confirmerId: string;
  override?: { exceptionId: string; rationale: string };
  /** The exception named by override.exceptionId, looked up in the caller's tenant (null when absent). */
  exception?: TierOverrideException | null;
  /** Every id the assessed model is known by (inventory id and catalog id). */
  modelIds: readonly string[];
  now: Date;
};

export type TierConfirmationDecision =
  | { allowed: true; overrideApplied: boolean }
  | { allowed: false; reason: string };

const sameActor = (left: string, right: string): boolean =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

export const evaluateTierConfirmation = (input: TierConfirmationInput): TierConfirmationDecision => {
  if (tierRank(input.confirmedTier) >= tierRank(input.calculatedTier)) {
    // An override is only meaningful when it lowers the tier; one that is not
    // needed is not recorded.
    return { allowed: true, overrideApplied: false };
  }
  const { override, exception } = input;
  if (!override) return { allowed: false, reason: TIER_FLOOR_VIOLATION };

  const label = `tier override exception ${override.exceptionId}`;
  const deny = (reason: string): TierConfirmationDecision => ({ allowed: false, reason });

  if (!override.rationale.trim()) return deny("tier override requires a rationale");
  if (!exception) return deny(`${label} was not found`);
  if (exception.exceptionType !== "RISK_TIER_OVERRIDE") return deny(`${label} is not a RISK_TIER_OVERRIDE exception`);
  if (exception.status !== "ACTIVE") return deny(`${label} is not ACTIVE`);
  // Exceptions are time-bound: one without an expiry never qualifies.
  const expiresAt = exception.expiresAt === null ? Number.NaN : new Date(exception.expiresAt).getTime();
  if (!(expiresAt > input.now.getTime())) return deny(`${label} has expired`);
  if (!input.modelIds.includes(exception.modelId)) return deny(`${label} does not cover this model`);
  if (!exception.approvedById?.trim() || sameActor(exception.approvedById, input.confirmerId)) {
    return deny(`${label} must be approved by someone other than the confirmer`);
  }
  return { allowed: true, overrideApplied: true };
};
