import type { AssuranceStatus } from "./assurance.js";
import { outcomeBlocks, type AssessmentRequirements } from "./control-profile.js";

// RBI MRMF §§29-31, 36 (finding F05): independent validation happens before
// production, against a staging or sandbox deployment of the same artifact,
// and production output is checked against what was validated.

/**
 * What a validation is bound to: the artifact digest when the model has one,
 * else its registered model version, else (an externally served model) the
 * provider's model id.
 */
export const artifactIdentityOf = (model: {
  artifactDigest?: string | null;
  modelVersionId?: string | null;
  providerModelId: string;
}): string =>
  model.artifactDigest ?? (model.modelVersionId ? `version:${model.modelVersionId}` : `provider:${model.providerModelId}`);

export type PreProductionValidationRecord = {
  status: "RUNNING" | "COMPLETED" | "FAILED";
  artifactIdentity: string;
  fairnessStatus?: "PASS" | "FAIL" | "INCONCLUSIVE" | null;
  hallucinationStatus?: "PASS" | "FAIL" | "INCONCLUSIVE" | null;
};

/**
 * Reasons a model may not serve production yet: no completed pre-production
 * validation, one bound to a different artifact, or results the tier's
 * requirements block on (informational results never do).
 */
export const evaluatePreProductionValidation = (input: {
  required: boolean;
  validation: PreProductionValidationRecord | null | undefined;
  currentArtifactIdentity: string;
  requirements: AssessmentRequirements;
}): string[] => {
  if (!input.required) return [];
  const { validation } = input;
  if (!validation || validation.status !== "COMPLETED") {
    return ["no completed independent pre-production validation"];
  }
  if (validation.artifactIdentity !== input.currentArtifactIdentity) {
    return ["the pre-production validation is not bound to this artifact"];
  }
  if (
    outcomeBlocks(input.requirements.fairness, validation.fairnessStatus) ||
    outcomeBlocks(input.requirements.hallucination, validation.hallucinationStatus)
  ) {
    return ["the pre-production validation did not meet the tier's requirements in the approved framework"];
  }
  return [];
};

export type StabilityAssessment = {
  status: AssuranceStatus;
  deltas: { fairnessScore?: number; hallucinationRate?: number };
  reason?: string;
};

/**
 * §36 output stability: the production evaluation scores must stay within
 * `tolerance` (absolute) of the scores the model was validated with before
 * production. A score is compared only with one measured on the same
 * assessment dataset version: scores from different datasets measure
 * different questions, not a change in the model. Without a comparable pair
 * there is nothing to judge: NOT_ASSESSED.
 */
export const evaluateOutputStability = (input: {
  preProduction:
    | { fairnessScore?: number | null; hallucinationRate?: number | null; datasetVersion?: string | null }
    | null
    | undefined;
  production: {
    fairnessScore?: number | null;
    fairnessDatasetVersion?: string | null;
    hallucinationRate?: number | null;
    hallucinationDatasetVersion?: string | null;
  };
  tolerance: number;
}): StabilityAssessment => {
  const deltas: StabilityAssessment["deltas"] = {};
  const pre = input.preProduction;
  const sameDataset = (version: string | null | undefined) => Boolean(pre?.datasetVersion) && version === pre?.datasetVersion;
  let differentDatasets = false;
  if (pre?.fairnessScore != null && input.production.fairnessScore != null) {
    if (sameDataset(input.production.fairnessDatasetVersion)) {
      deltas.fairnessScore = Math.abs(input.production.fairnessScore - pre.fairnessScore);
    } else differentDatasets = true;
  }
  if (pre?.hallucinationRate != null && input.production.hallucinationRate != null) {
    if (sameDataset(input.production.hallucinationDatasetVersion)) {
      deltas.hallucinationRate = Math.abs(input.production.hallucinationRate - pre.hallucinationRate);
    } else differentDatasets = true;
  }
  const measured = Object.values(deltas);
  if (measured.length === 0) {
    return {
      status: "NOT_ASSESSED",
      deltas,
      reason: differentDatasets
        ? "pre-production and production scores were measured on different assessment datasets"
        : "no pre-production and production scores to compare"
    };
  }
  return measured.some((delta) => delta > input.tolerance)
    ? { status: "FAIL", deltas, reason: `production scores moved more than ${input.tolerance} from pre-production validation` }
    : { status: "PASS", deltas };
};
