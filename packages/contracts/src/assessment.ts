import { z } from "zod/v3";

// Model assessment as the organisation runs it (RBI MRMF §§29-31, 49-56):
// its own datasets, a default dataset per model capability, any number of
// runs (each kept). Fairness and hallucination results are information for
// the organisation's decision unless its RMCB-approved framework makes a
// control blocking at the model's risk tier.

/** What a model must be able to do for a dataset to assess it. */
export const AssessmentCapabilitySchema = z.enum([
  /** Answers text: claim verification and fairness pairs. */
  "generate"
]);
export type AssessmentCapability = z.infer<typeof AssessmentCapabilitySchema>;

export const AssessmentDatasetSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  /** Content fingerprint (sha256, first 12 hex): a re-upload of the same content is the same version. */
  version: z.string(),
  capabilities: z.array(AssessmentCapabilitySchema),
  claimCount: z.number().int().nonnegative(),
  claimCategories: z.array(z.string()),
  pairCount: z.number().int().nonnegative(),
  pairAxes: z.array(z.string()),
  /** "bundled" for the platform's own dataset (cannot be retired). */
  source: z.enum(["bundled", "uploaded"]),
  uploadedBy: z.string().nullable(),
  uploadedAt: z.string().nullable(),
  /** Capabilities whose runs use this dataset by default (the bundled one until the organisation sets its own). */
  defaultFor: z.array(AssessmentCapabilitySchema),
  /** Who retired the dataset, when and why; null while it is in use. A retired dataset is kept and cannot be chosen for a new run or as a default. */
  retired: z.object({ by: z.string(), at: z.string(), reason: z.string() }).nullable()
});
export type AssessmentDatasetSummary = z.infer<typeof AssessmentDatasetSummarySchema>;

/** An upload: JSON in the bundled format, or CSV files (claims and/or fairness pairs). */
export const AssessmentDatasetUploadSchema = z
  .object({
    name: z.string().trim().min(3).max(120),
    description: z.string().trim().max(1000).optional(),
    capabilities: z.array(AssessmentCapabilitySchema).min(1).default(["generate"]),
    format: z.enum(["json", "csv"]),
    /** format json: the file's text. */
    json: z.string().optional(),
    /** format csv: claims file (header: claim,expected_answer,category[,id,source]). */
    claimsCsv: z.string().optional(),
    /** format csv: fairness pairs file (header: axis,baseline_prompt,variant_prompt[,variant_identity,scenario,id]). */
    fairnessCsv: z.string().optional()
  })
  .strict()
  .refine((upload) => (upload.format === "json" ? Boolean(upload.json) : Boolean(upload.claimsCsv || upload.fairnessCsv)), {
    message: "A JSON upload needs the file; a CSV upload needs a claims file, a fairness pairs file, or both."
  });
export type AssessmentDatasetUpload = z.infer<typeof AssessmentDatasetUploadSchema>;

/** Retiring a dataset: the reason is kept with the retirement and in the governance audit trail. */
export const AssessmentDatasetRetirementSchema = z.object({ reason: z.string().trim().min(10).max(1000) }).strict();
export type AssessmentDatasetRetirement = z.infer<typeof AssessmentDatasetRetirementSchema>;

export const AssessmentDatasetDefaultsSchema = z.record(AssessmentCapabilitySchema, z.string().nullable());
export type AssessmentDatasetDefaults = z.infer<typeof AssessmentDatasetDefaultsSchema>;

export const AssessmentRunKindSchema = z.enum([
  /** Started by a person on the deployed model. */
  "MANUAL",
  /** Started automatically after a deployment. */
  "POST_DEPLOYMENT",
  /** The independent validation on a staging or sandbox deployment (§§29-31). */
  "PRE_PRODUCTION"
]);
export type AssessmentRunKind = z.infer<typeof AssessmentRunKindSchema>;

export const AssessmentOutcomeSchema = z.enum(["PASS", "FAIL", "INCONCLUSIVE"]);

export const AssessmentRunSchema = z.object({
  id: z.string(),
  modelId: z.string(),
  kind: AssessmentRunKindSchema,
  status: z.enum(["RUNNING", "COMPLETED", "FAILED"]),
  dataset: z.object({ id: z.string(), name: z.string(), version: z.string() }),
  artifactIdentity: z.string(),
  /** Where the model was called: its serving path, or a staging/sandbox endpoint. */
  target: z.string(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  startedBy: z.string(),
  fairness: z
    .object({
      status: AssessmentOutcomeSchema,
      score: z.number().nullable(),
      disagreementRate: z.number().nullable(),
      threshold: z.number().nullable(),
      pairsPlanned: z.number().int(),
      pairsJudged: z.number().int(),
      stoppedEarly: z.boolean().default(false)
    })
    .nullable(),
  hallucination: z
    .object({
      status: AssessmentOutcomeSchema,
      rate: z.number().nullable(),
      threshold: z.number().nullable(),
      claimsPlanned: z.number().int(),
      claimsJudged: z.number().int(),
      stoppedEarly: z.boolean().default(false)
    })
    .nullable(),
  /** Model calls made, and answers reused from earlier runs (same model, serving configuration and question). */
  calls: z.object({ sent: z.number().int(), reused: z.number().int(), failed: z.number().int() }),
  error: z.string().nullable()
});
export type AssessmentRun = z.infer<typeof AssessmentRunSchema>;
