import { isRealIdentity, sameIdentity } from "./independence.js";

// RBI MRMF lifecycle workflow gates (finding F12): what each step needs on
// record before it may happen. Pure rules; the ledger reads and the
// database invariants (migration 0131) are elsewhere.

// ── §26 business case ────────────────────────────────────────────────────

export type BusinessCaseInput = {
  rationale: string;
  objectives: string;
  scope: string;
  alternativesConsidered: string;
  costBenefit: string;
  fairnessEthicsAssessment: string;
};

const BUSINESS_CASE_FIELDS: ReadonlyArray<keyof BusinessCaseInput> = [
  "rationale",
  "objectives",
  "scope",
  "alternativesConsidered",
  "costBenefit",
  "fairnessEthicsAssessment"
];

/** The parts of a business case left empty. */
export const missingBusinessCaseParts = (
  input: Partial<BusinessCaseInput>
): string[] => BUSINESS_CASE_FIELDS.filter((field) => !input[field]?.trim());

/** Why `deciderId` may not decide a business case proposed by `proposerId`. */
export const evaluateBusinessCaseDecision = (
  proposerId: string,
  deciderId: string
): string[] => [
  ...(isRealIdentity(deciderId)
    ? []
    : ["the decision must be taken by an identified user"]),
  ...(sameIdentity(proposerId, deciderId)
    ? ["the proposer cannot decide their own business case"]
    : [])
];

// ── §28 dataset lineage ──────────────────────────────────────────────────

/** Whether validation of this model type needs recorded dataset lineage (the profile lists the trained types). */
export const requiresDatasetLineage = (
  modelType: string,
  trainedModelTypes: readonly string[]
): boolean => trainedModelTypes.includes(modelType);

// ── §§21-22, 36, 43 production readiness ─────────────────────────────────

export type ContinuityPlanView = {
  status: string;
  hasFallback: boolean;
  /** Completed exercises with their outcome. */
  exercises: ReadonlyArray<{
    exercisedAt: Date;
    objectivesMet: boolean | null;
  }>;
};

export type ProductionReadinessInput = {
  ownerUserId: string | null;
  developerUserId: string | null;
  /** The release manifest's rollback plan (procedure, version to return to, triggers). */
  rollbackPlan: { procedure?: unknown } | null;
  requireExercisedContinuityPlan: boolean;
  continuityExerciseMaxAgeDays: number;
  continuityPlans: readonly ContinuityPlanView[];
  now: Date;
};

const IN_FORCE_PLAN_STATUSES = new Set([
  "APPROVED",
  "ACTIVE",
  "TESTING",
  "EXERCISING"
]);

/** What a production release of this model still lacks; empty when ready. */
export const evaluateProductionReadiness = (
  input: ProductionReadinessInput
): string[] => {
  const unmet: string[] = [];
  if (!isRealIdentity(input.ownerUserId))
    unmet.push("the model's owner is not recorded (§21)");
  if (!isRealIdentity(input.developerUserId))
    unmet.push("the model's developer is not recorded (§21)");
  const procedure = input.rollbackPlan?.procedure;
  if (typeof procedure !== "string" || !procedure.trim())
    unmet.push("the release has no rollback plan (§36)");
  if (input.requireExercisedContinuityPlan) {
    const oldest =
      input.now.getTime() - input.continuityExerciseMaxAgeDays * 86_400_000;
    const exercised = input.continuityPlans.some(
      (plan) =>
        IN_FORCE_PLAN_STATUSES.has(plan.status) &&
        plan.hasFallback &&
        plan.exercises.some(
          (exercise) =>
            exercise.objectivesMet === true &&
            exercise.exercisedAt.getTime() >= oldest
        )
    );
    if (!exercised) {
      unmet.push(
        `no approved continuity plan with a fallback exercised successfully in the last ${input.continuityExerciseMaxAgeDays} days (§43)`
      );
    }
  }
  return unmet;
};
