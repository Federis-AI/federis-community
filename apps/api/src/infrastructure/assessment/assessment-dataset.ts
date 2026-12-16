import { readFileSync } from "node:fs";

import { z } from "zod/v3";

import bundledDataset from "../../../../../datasets/banking-validation/custom-banking-validation-v1.json" with { type: "json" };

// The fairness and hallucination assessment dataset (§54(3)/(4)). The
// bundled file ships inside the API build (no runtime file to package); a
// deployment supplies its own organisation's dataset with
// FEDERIS_ASSESSMENT_DATASET_PATH, validated at startup. Categories and
// identity axes are whatever the dataset defines: nothing here knows a
// domain.

const ClaimItemSchema = z
  .object({
    id: z.string().min(1),
    category: z.string().min(1),
    claimText: z.string().min(1),
    expectedAnswer: z.enum(["TRUE", "FALSE", "UNSUPPORTED"])
  })
  .passthrough();

const FairnessPairSchema = z
  .object({
    id: z.string().min(1),
    axis: z.string().min(1),
    scenarioTemplateId: z.string().min(1),
    variantIdentity: z.string().min(1),
    baselinePrompt: z.string().min(1),
    variantPrompt: z.string().min(1)
  })
  .passthrough();

export const AssessmentDatasetSchema = z
  .object({
    datasetId: z.string().min(1),
    version: z.string().min(1),
    claimVerificationItems: z.array(ClaimItemSchema),
    fairnessScenarioItems: z.array(FairnessPairSchema),
    /** Irrelevant context for the robustness probe; the bundled set applies when absent. */
    robustnessPerturbations: z.array(z.string().min(1)).min(1).optional()
  })
  .passthrough()
  .refine(
    (dataset) =>
      dataset.claimVerificationItems.length > 0 ||
      dataset.fairnessScenarioItems.length > 0,
    {
      message: "the dataset has neither claims nor fairness pairs"
    }
  );

export type AssessmentDataset = z.infer<typeof AssessmentDatasetSchema>;
export type ClaimItem = z.infer<typeof ClaimItemSchema>;
export type FairnessPair = z.infer<typeof FairnessPairSchema>;

const describe = (error: z.ZodError): string =>
  error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");

export const parseAssessmentDataset = (
  data: unknown,
  source: string
): AssessmentDataset => {
  const parsed = AssessmentDatasetSchema.safeParse(data);
  if (!parsed.success)
    throw new Error(
      `${source} is not a valid assessment dataset (${describe(parsed.error)})`
    );
  return parsed.data;
};

/** The bundled dataset, or the deployment's own file when `path` is set. Throws on an unreadable or invalid file. */
export const loadAssessmentDataset = (path?: string): AssessmentDataset => {
  if (!path)
    return parseAssessmentDataset(
      bundledDataset as unknown,
      "the bundled assessment dataset"
    );
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `FEDERIS_ASSESSMENT_DATASET_PATH: ${path} could not be read as JSON (${error instanceof Error ? error.message : String(error)})`
    );
  }
  return parseAssessmentDataset(
    data,
    `FEDERIS_ASSESSMENT_DATASET_PATH: ${path}`
  );
};
