import { z } from "zod/v3";

export const RiskTierSchema = z.enum([
  "TIER_1_CRITICAL",
  "TIER_2_HIGH",
  "TIER_3_MEDIUM",
  "TIER_4_LOW",
]);

export const RiskAppetiteVersionSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  versionNumber: z.number().positive(),
  name: z.string().min(1),
  description: z.string().optional(),
  thresholds: z.record(z.unknown()),
  approvedByBody: z.string().optional(),
  approvedAt: z.date().optional(),
  approvalEvidenceRef: z.string().optional(),
  /** The RMCB resolution that approved it: its digest, title and type (the document is in the evidence store). */
  approvalEvidenceSha256: z.string().optional(),
  approvalEvidenceTitle: z.string().optional(),
  approvalEvidenceContentType: z.string().optional(),
  discardedBy: z.string().optional(),
  discardedAt: z.date().optional(),
  discardReason: z.string().optional(),
  effectiveFrom: z.date(),
  effectiveUntil: z.date().optional(),
  reviewDueAt: z.date(),
  predecessorId: z.string().uuid().optional(),
  createdAt: z.date(),
  createdBy: z.string(),
  rowVersion: z.number(),
  publicationStatus: z.enum(["DRAFT", "PUBLISHED", "SUPERSEDED", "DISCARDED"]),
});

export type RiskAppetiteVersion = z.infer<typeof RiskAppetiteVersionSchema>;

export const RiskToleranceRuleSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  appetiteVersionId: z.string().uuid(),
  ruleCode: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  factor: z.enum([
    "MATERIALITY",
    "COMPLEXITY",
    "CONSUMER_IMPACT",
    "REGULATORY_SIGNIFICANCE",
    "AUTONOMY",
    "RELIANCE",
  ]),
  thresholdType: z.enum(["MAXIMUM", "MINIMUM", "RANGE"]),
  thresholdValue: z.number(),
  breachAction: z.enum([
    "ALERT",
    "REVIEW",
    "RESTRICT",
    "SUSPEND",
    "DECOMMISSION",
  ]),
  createdAt: z.date(),
  createdBy: z.string(),
  rowVersion: z.number(),
});

export type RiskToleranceRule = z.infer<typeof RiskToleranceRuleSchema>;

export const RiskAssessmentSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  modelId: z.string().uuid(),
  assessmentNumber: z.number().positive(),
  /** The framework version in force at the assessment; null = the platform baseline (none approved). */
  policyVersionId: z.string().uuid().nullable(),
  appetiteVersionId: z.string().uuid().optional(),
  calculatedTier: RiskTierSchema,
  confirmedTier: RiskTierSchema.optional(),
  confirmedById: z.string().optional(),
  confirmedAt: z.date().optional(),
  antiDilutionApplied: z.boolean(),
  antiDilutionReason: z.string().optional(),
  tierOverrideExceptionId: z.string().uuid().optional(),
  tierOverrideRationale: z.string().optional(),
  nextReviewDue: z.date(),
  reviewTrigger: z.string().optional(),
  assessedAt: z.date(),
  assessedById: z.string(),
  createdAt: z.date(),
  rowVersion: z.number(),
});

export type RiskAssessment = z.infer<typeof RiskAssessmentSchema>;

export const RiskFactorResultSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  assessmentId: z.string().uuid(),
  factor: z.string(),
  score: z.number().nonnegative(),
  maximumScore: z.number().positive(),
  weight: z.number().positive(),
  rationale: z.string(),
  evidenceRefs: z.array(z.record(z.unknown())),
  assessedAt: z.date(),
  assessedById: z.string(),
  createdAt: z.date(),
});

export type RiskFactorResult = z.infer<typeof RiskFactorResultSchema>;

// Request shape for one assessed factor. The tier is computed from these
// levels on the server (policy kernel); callers never supply it.
export const RiskFactorLevelSchema = z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);

export const RiskFactorInputSchema = z.object({
  level: RiskFactorLevelSchema,
  rationale: z.string().trim().min(1),
  evidenceRefs: z.array(z.record(z.unknown()))
}).strict();

export type RiskFactorInput = z.infer<typeof RiskFactorInputSchema>;

// Strict so a misspelt factor name is rejected instead of silently dropped.
export const RiskFactorInputsSchema = z.object({
  materiality: RiskFactorInputSchema,
  complexity: RiskFactorInputSchema,
  autonomy: RiskFactorInputSchema.optional(),
  reliance: RiskFactorInputSchema.optional(),
  consumerImpact: RiskFactorInputSchema.optional(),
  regulatorySignificance: RiskFactorInputSchema.optional()
}).strict();

export type RiskFactorInputs = z.infer<typeof RiskFactorInputsSchema>;

export const RiskScenarioSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  scenarioType: z.enum([
    "STRESS",
    "CONCENTRATION",
    "DEPENDENCY_FAILURE",
    "PROVIDER_FAILURE",
    "CASCADE",
    "CUSTOM",
  ]),
  parameters: z.record(z.unknown()),
  affectedModels: z.array(z.record(z.unknown())),
  exposureResult: z.record(z.unknown()).optional(),
  comparedToAppetite: z.string().optional(),
  ranAt: z.date().optional(),
  ranById: z.string().optional(),
  createdAt: z.date(),
  createdBy: z.string(),
  rowVersion: z.number(),
});

export type RiskScenario = z.infer<typeof RiskScenarioSchema>;

export const RiskTreatmentSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  assessmentId: z.string().uuid(),
  treatmentType: z.enum([
    "ACCEPT",
    "MITIGATE",
    "AVOID",
    "TRANSFER",
    "ENHANCE_CONTROL",
  ]),
  description: z.string(),
  ownerId: z.string(),
  dueDate: z.date(),
  completedAt: z.date().optional(),
  evidenceRefs: z.array(z.record(z.unknown())),
  status: z.enum([
    "PENDING",
    "IN_PROGRESS",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ]),
  createdAt: z.date(),
  createdBy: z.string(),
  updatedAt: z.date(),
  rowVersion: z.number(),
});

export type RiskTreatment = z.infer<typeof RiskTreatmentSchema>;
