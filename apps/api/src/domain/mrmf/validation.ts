import { z } from "zod/v3";

export const ValidationCaseStatusSchema = z.enum([
  "PLANNED",
  "IN_PROGRESS",
  "FINDINGS_REVIEW",
  "REPORT_DRAFTING",
  "SUBMISSION_READY",
  "SUBMITTED",
  "ACCEPTED",
  "CONDITIONAL_ACCEPTANCE",
  "REJECTED",
  "WITHDRAWN"
]);

export const ValidationCaseSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  caseRef: z.string(),
  modelId: z.string().uuid(),
  modelVersionId: z.string().uuid().optional(),
  templateId: z.string().uuid().optional(),
  validationPurpose: z.string(),
  scopeDescription: z.string(),
  validationMethod: z.enum([
    "INDEPENDENT",
    "THIRD_PARTY",
    "INTERNAL_INDEPENDENT",
    "CHALLENGER_MODEL",
    "BACK_TESTING",
    "BENCHMARK_TESTING",
    "PILOT_TESTING",
    "DOCUMENTATION_REVIEW",
    "HYBRID"
  ]),
  assignedValidatorId: z.string(),
  independenceAttestationId: z.string().uuid().optional(),
  startDate: z.date(),
  targetCompletionDate: z.date(),
  actualCompletionDate: z.date().optional(),
  status: ValidationCaseStatusSchema,
  statusReason: z.string().optional(),
  createdAt: z.date(),
  createdBy: z.string(),
  updatedAt: z.date(),
  rowVersion: z.number(),
});

export type ValidationCase = z.infer<typeof ValidationCaseSchema>;

export const ValidationTestSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  testCode: z.string(),
  name: z.string(),
  description: z.string().optional(),
  testCategory: z.enum([
    "PERFORMANCE", "FAIRNESS", "ROBUSTNESS", "SECURITY", "INTERPRETABILITY",
    "REPRODUCIBILITY", "DATA_QUALITY", "COMPLIANCE", "OPERATIONAL", "OTHER"
  ]),
  testType: z.enum([
    "QUANTITATIVE", "QUALITATIVE", "AUTOMATED", "MANUAL", "STATISTICAL",
    "SCENARIO_BASED", "BENCHMARK", "EXPERT_REVIEW"
  ]),
  acceptanceCriteria: z.string(),
  evidenceRequirements: z.array(z.record(z.unknown())),
  createdAt: z.date(),
  createdBy: z.string(),
  updatedAt: z.date(),
  rowVersion: z.number(),
  /** Set once retired: kept for the executions made with it, never used again (migration 0142). */
  retiredAt: z.date().nullable().optional(),
  retiredBy: z.string().nullable().optional(),
  retirementReason: z.string().nullable().optional(),
});

export type ValidationTest = z.infer<typeof ValidationTestSchema>;

export const ValidationTestExecutionSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  caseId: z.string().uuid(),
  testId: z.string().uuid(),
  executedById: z.string(),
  executionDate: z.date(),
  testEnvironment: z.string(),
  testDataRef: z.string().optional(),
  testConfiguration: z.record(z.unknown()),
  rawResults: z.record(z.unknown()),
  processedResults: z.record(z.unknown()),
  resultOutcome: z.enum(["PASS", "FAIL", "WARNING", "INCONCLUSIVE", "NOT_APPLICABLE"]),
  findings: z.array(z.record(z.unknown())),
  evidenceRefs: z.array(z.record(z.unknown())),
  createdAt: z.date(),
  rowVersion: z.number(),
});

export type ValidationTestExecution = z.infer<typeof ValidationTestExecutionSchema>;

export const ValidationFindingSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  caseId: z.string().uuid(),
  testExecutionId: z.string().uuid().optional(),
  findingCode: z.string(),
  findingType: z.enum(["DEFICIENCY", "OBSERVATION", "RECOMMENDATION", "LIMITATION"]),
  severity: z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"]),
  description: z.string(),
  impactAssessment: z.string().optional(),
  remediationRequired: z.boolean(),
  remediationOwner: z.string().optional(),
  remediationDueDate: z.date().optional(),
  remediationStatus: z.enum(["OPEN", "IN_PROGRESS", "REMEDIATED", "ACCEPTED_RISK", "CONDITIONALLY_CLOSED", "REJECTED"]),
  remediationEvidence: z.array(z.record(z.unknown())),
  /** Exception (federis_model_exception_approvals) that covers this finding while unresolved. */
  waiverExceptionId: z.string().uuid().optional(),
  createdAt: z.date(),
  createdBy: z.string(),
  updatedAt: z.date(),
  rowVersion: z.number(),
});

export type ValidationFinding = z.infer<typeof ValidationFindingSchema>;

export const ValidationReportSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  caseId: z.string().uuid(),
  reportVersion: z.number(),
  reportType: z.enum([
    "VALIDATION_REPORT",
    "INDEPENDENT_REVIEW",
    "THIRD_PARTY_ASSESSMENT",
    "CHALLENGER_ANALYSIS",
    "PERFORMANCE_CERTIFICATION"
  ]),
  reportStatus: z.enum(["DRAFT", "UNDER_REVIEW", "REVIEWED", "APPROVED", "SUBMITTED", "ACCEPTED", "REVISION_REQUIRED"]),
  executiveSummary: z.string(),
  methodology: z.string(),
  scopeAndLimitations: z.string(),
  keyFindings: z.array(z.record(z.unknown())),
  overallConclusion: z.string(),
  recommendation: z.string(),
  draftAuthorId: z.string(),
  draftDate: z.date(),
  reviewAuthorId: z.string().optional(),
  reviewDate: z.date().optional(),
  approvalDecisionId: z.string().uuid().optional(),
  submissionDate: z.date().optional(),
  submissionReceiptRef: z.string().optional(),
  retentionUntil: z.date().optional(),
  evidenceRefs: z.array(z.record(z.unknown())),
  createdAt: z.date(),
  rowVersion: z.number(),
});

export type ValidationReport = z.infer<typeof ValidationReportSchema>;
