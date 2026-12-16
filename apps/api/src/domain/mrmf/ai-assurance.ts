import { z } from "zod/v3";

export const AIPassportSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  modelId: z.string().uuid(),
  passportVersion: z.number(),
  passportStatus: z.enum(["DRAFT", "UNDER_REVIEW", "APPROVED", "REVISION_REQUIRED", "PUBLISHED", "ARCHIVED"]),
  intendedUseDescription: z.string(),
  limitations: z.string(),
  prohibitedUses: z.array(z.record(z.unknown())),
  trainingDataDescription: z.record(z.unknown()),
  methodologySummary: z.string(),
  performanceCharacteristics: z.record(z.unknown()),
  biasMitigationMeasures: z.array(z.record(z.unknown())),
  explainabilityMethods: z.array(z.record(z.unknown())),
  humanOversightRequirements: z.record(z.unknown()),
  consumerDisclosureRequired: z.boolean(),
  consumerDisclosureText: z.string().optional(),
  lastReviewDate: z.date().optional(),
  nextReviewDate: z.date(),
  approvedById: z.string().optional(),
  approvedAt: z.date().optional(),
  createdAt: z.date(),
  createdBy: z.string(),
  updatedAt: z.date(),
  rowVersion: z.number(),
});

export type AIPassport = z.infer<typeof AIPassportSchema>;

export const FairnessEvaluationSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  modelId: z.string().uuid(),
  modelVersionId: z.string().uuid().optional(),
  evaluationType: z.enum([
    "DISPARATE_IMPACT",
    "STATISTICAL_PARITY",
    "EQUAL_OPPORTUNITY",
    "EQUALIZED_ODDS",
    "CALIBRATION",
    "INDIVIDUAL_FAIRNESS",
    "COUNTERFACTUAL",
    "MIXED",
    "CUSTOM"
  ]),
  evaluationDate: z.date(),
  evaluatorId: z.string(),
  protectedAttributes: z.array(z.record(z.unknown())),
  fairnessMetrics: z.record(z.unknown()),
  thresholdsApplied: z.record(z.unknown()),
  resultsByGroup: z.record(z.unknown()),
  overallAssessment: z.enum([
    "SATISFACTORY",
    "ACCEPTABLE_WITH_CONDITIONS",
    "NEEDS_IMPROVEMENT",
    "UNACCEPTABLE"
  ]),
  disparitiesIdentified: z.array(z.record(z.unknown())),
  biasDetected: z.boolean(),
  mitigationRequired: z.boolean(),
  mitigationMeasures: z.array(z.record(z.unknown())),
  testDataRef: z.string().optional(),
  evaluationEnvironment: z.string().optional(),
  evidenceRefs: z.array(z.record(z.unknown())),
  createdAt: z.date(),
  rowVersion: z.number(),
});

export type FairnessEvaluation = z.infer<typeof FairnessEvaluationSchema>;

export const RedTeamEvaluationSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  modelId: z.string().uuid(),
  modelVersionId: z.string().uuid().optional(),
  evaluationDate: z.date(),
  teamLeadId: z.string(),
  teamComposition: z.array(z.record(z.unknown())),
  evaluationScope: z.array(z.record(z.unknown())),
  attackScenarios: z.array(z.record(z.unknown())),
  vulnerabilitiesFound: z.array(z.record(z.unknown())),
  successfulAttacks: z.array(z.record(z.unknown())),
  failedDefenses: z.array(z.record(z.unknown())),
  severityDistribution: z.record(z.unknown()),
  overallRiskLevel: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]),
  remediationRequired: z.boolean(),
  remediationPriorities: z.array(z.record(z.unknown())),
  retestRequired: z.boolean(),
  retestDate: z.date().optional(),
  evidenceRefs: z.array(z.record(z.unknown())),
  createdAt: z.date(),
  rowVersion: z.number(),
});

export type RedTeamEvaluation = z.infer<typeof RedTeamEvaluationSchema>;
