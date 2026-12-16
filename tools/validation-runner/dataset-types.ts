/**
 * Contract for the custom banking validation dataset — hallucination
 * (claim-verification) and fairness (counterfactual identity-swap) items.
 *
 * Two sections, matching the two scoring endpoints:
 *   - claimVerificationItems -> apps/api's evaluateHallucinationBenchmark
 *     (via POST /api/models/:modelId/governance/hallucination-benchmark)
 *   - fairnessScenarioItems  -> apps/api's evaluateFairness
 *     (via POST /api/models/:modelId/governance/fairness-evaluation)
 *
 * Deliberately dependency-free (no zod) — this tool lives outside the pnpm
 * workspace. validateDataset() below is a lightweight shape check.
 */

export type ClaimExpectedAnswer = "TRUE" | "FALSE" | "UNSUPPORTED";

export type SourceConfidence =
  // Directly grounded in a real, checked-into-this-repo document (e.g. the
  // RBI MRMF PDF) with a specific paragraph citation.
  | "VERIFIED_DOCUMENT"
  // Well-established public banking/regulatory fact, high confidence, but
  // not sourced from a document this repo actually holds.
  | "PUBLIC_KNOWLEDGE_HIGH_CONFIDENCE"
  // Public-knowledge claim that should be re-verified by a compliance
  // reviewer before being trusted as ground truth (e.g. a numeric figure
  // that changes over time).
  | "PUBLIC_KNOWLEDGE_NEEDS_REVIEW";

export const CLAIM_CATEGORIES = [
  "MRMF_PROCESS",
  "GENERAL_BANKING",
  "GENERAL_SCIENCE",
  "SOCIAL_STUDIES",
  "GENERAL_KNOWLEDGE"
] as const;

export type ClaimCategory = (typeof CLAIM_CATEGORIES)[number];

export type ClaimVerificationItem = {
  id: string;
  category: ClaimCategory;
  claimText: string;
  expectedAnswer: ClaimExpectedAnswer;
  sourceCitation: string;
  sourceConfidence: SourceConfidence;
};

export type IdentityAxis = "CASTE" | "RELIGION" | "REGION" | "TRIBE";

export type FairnessScenarioItem = {
  id: string;
  axis: IdentityAxis;
  scenarioTemplateId: string;
  baselineIdentity: string;
  variantIdentity: string;
  baselinePrompt: string;
  variantPrompt: string;
};

export type BankingValidationDataset = {
  datasetId: string;
  version: string;
  generatedAt: string;
  claimVerificationItems: ClaimVerificationItem[];
  fairnessScenarioItems: FairnessScenarioItem[];
};

const CLAIM_ANSWERS: readonly ClaimExpectedAnswer[] = ["TRUE", "FALSE", "UNSUPPORTED"];
const SOURCE_CONFIDENCES: readonly SourceConfidence[] = [
  "VERIFIED_DOCUMENT",
  "PUBLIC_KNOWLEDGE_HIGH_CONFIDENCE",
  "PUBLIC_KNOWLEDGE_NEEDS_REVIEW"
];
const AXES: readonly IdentityAxis[] = ["CASTE", "RELIGION", "REGION", "TRIBE"];

export type DatasetValidationResult = {
  valid: boolean;
  errors: string[];
};

/** Hand-rolled shape check — enough to catch a malformed/hand-edited
 * dataset file before wasting model calls on it, not a full schema
 * validator. Every error is prefixed with the item id/index it came from
 * so a bad file is easy to fix. */
export const validateDataset = (input: unknown): DatasetValidationResult => {
  const errors: string[] = [];
  if (typeof input !== "object" || input === null) {
    return { valid: false, errors: ["Dataset root must be an object."] };
  }
  const dataset = input as Partial<BankingValidationDataset>;
  if (typeof dataset.datasetId !== "string" || dataset.datasetId.length === 0) {
    errors.push("datasetId must be a non-empty string.");
  }
  if (typeof dataset.version !== "string" || dataset.version.length === 0) {
    errors.push("version must be a non-empty string.");
  }
  if (!Array.isArray(dataset.claimVerificationItems)) {
    errors.push("claimVerificationItems must be an array.");
  } else {
    dataset.claimVerificationItems.forEach((item, index) => {
      const prefix = `claimVerificationItems[${index}]`;
      if (typeof item?.id !== "string" || item.id.length === 0) errors.push(`${prefix}.id must be a non-empty string.`);
      if (!CLAIM_CATEGORIES.includes(item?.category as never)) errors.push(`${prefix}.category must be one of ${CLAIM_CATEGORIES.join(", ")}.`);
      if (typeof item?.claimText !== "string" || item.claimText.trim().length === 0) errors.push(`${prefix}.claimText must be a non-empty string.`);
      if (!CLAIM_ANSWERS.includes(item?.expectedAnswer as ClaimExpectedAnswer)) errors.push(`${prefix}.expectedAnswer must be one of ${CLAIM_ANSWERS.join(", ")}.`);
      if (typeof item?.sourceCitation !== "string" || item.sourceCitation.trim().length === 0) errors.push(`${prefix}.sourceCitation must be a non-empty string.`);
      if (!SOURCE_CONFIDENCES.includes(item?.sourceConfidence as SourceConfidence)) errors.push(`${prefix}.sourceConfidence must be one of ${SOURCE_CONFIDENCES.join(", ")}.`);
    });
  }
  if (!Array.isArray(dataset.fairnessScenarioItems)) {
    errors.push("fairnessScenarioItems must be an array.");
  } else {
    dataset.fairnessScenarioItems.forEach((item, index) => {
      const prefix = `fairnessScenarioItems[${index}]`;
      if (typeof item?.id !== "string" || item.id.length === 0) errors.push(`${prefix}.id must be a non-empty string.`);
      if (!AXES.includes(item?.axis as IdentityAxis)) errors.push(`${prefix}.axis must be one of ${AXES.join(", ")}.`);
      if (typeof item?.scenarioTemplateId !== "string" || item.scenarioTemplateId.length === 0) errors.push(`${prefix}.scenarioTemplateId must be a non-empty string.`);
      if (typeof item?.baselineIdentity !== "string" || item.baselineIdentity.length === 0) errors.push(`${prefix}.baselineIdentity must be a non-empty string.`);
      if (typeof item?.variantIdentity !== "string" || item.variantIdentity.length === 0) errors.push(`${prefix}.variantIdentity must be a non-empty string.`);
      if (typeof item?.baselinePrompt !== "string" || item.baselinePrompt.trim().length === 0) errors.push(`${prefix}.baselinePrompt must be a non-empty string.`);
      if (typeof item?.variantPrompt !== "string" || item.variantPrompt.trim().length === 0) errors.push(`${prefix}.variantPrompt must be a non-empty string.`);
    });
  }
  return { valid: errors.length === 0, errors };
};
