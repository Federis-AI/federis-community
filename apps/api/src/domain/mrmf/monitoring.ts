import { z } from "zod/v3";

export const EvaluationRunSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  modelId: z.string().uuid(),
  modelVersionId: z.string().uuid().optional(),
  deploymentId: z.string().uuid().optional(),
  monitoringProfileId: z.string().uuid().optional(),
  runType: z.enum([
    "SCHEDULED",
    "ON_DEMAND",
    "TRIGGERED",
    "INCIDENT_RESPONSE",
    "ADMISSION_CHECK",
    "PERIODIC_REVIEW"
  ]),
  scheduledAt: z.date().optional(),
  startedAt: z.date(),
  completedAt: z.date().optional(),
  evaluationWindowStart: z.date(),
  evaluationWindowEnd: z.date(),
  sampleSize: z.number(),
  runStatus: z.enum([
    "PENDING",
    "RUNNING",
    "COMPLETED",
    "PARTIALLY_COMPLETED",
    "FAILED",
    "TIMEOUT",
    "CANCELLED"
  ]),
  performanceResults: z.record(z.unknown()),
  fairnessResults: z.record(z.unknown()),
  driftResults: z.record(z.unknown()),
  dataQualityResults: z.record(z.unknown()),
  operationalResults: z.record(z.unknown()),
  alertsTriggered: z.array(z.record(z.unknown())),
  breachesDetected: z.array(z.record(z.unknown())),
  evidenceRefs: z.array(z.record(z.unknown())),
  createdAt: z.date(),
  rowVersion: z.number(),
});

export type EvaluationRun = z.infer<typeof EvaluationRunSchema>;

export const MonitoringBreachSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  breachRef: z.string(),
  modelId: z.string().uuid(),
  deploymentId: z.string().uuid().optional(),
  evaluationRunId: z.string().uuid().optional(),
  breachType: z.enum([
    "PERFORMANCE_DEGRADATION",
    "FAIRNESS_VIOLATION",
    "ACCEPTABLE_DRIFT",
    "SEVERE_DRIFT",
    "DATA_QUALITY_ISSUE",
    "OPERATIONAL_ANOMALY",
    "SECURITY_INCIDENT",
    "AVAILABILITY_ISSUE",
    "OTHER"
  ]),
  breachCategory: z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"]),
  severity: z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"]),
  detectedAt: z.date(),
  breachDetails: z.record(z.unknown()),
  thresholdViolated: z.string(),
  observedValue: z.number().optional(),
  thresholdValue: z.number().optional(),
  detectionMethod: z.string(),
  immediateImpact: z.string().optional(),
  affectedInferenceCount: z.number(),
  affectedConsumers: z.number(),
  containmentStatus: z.enum([
    "OPEN",
    "INVESTIGATING",
    "CONTAINED",
    "MITIGATING",
    "MONITORING",
    "RESOLVED",
    "CLOSED",
    "ESCALATED"
  ]),
  containmentActions: z.array(z.record(z.unknown())),
  rootCauseAnalysis: z.string().optional(),
  rootCauseCategory: z.string().optional(),
  treatmentDecisionId: z.string().uuid().optional(),
  treatmentStatus: z.enum([
    "PENDING",
    "REVIEWING",
    "TREATMENT_SELECTED",
    "IMPLEMENTING",
    "VERIFIED",
    "ACCEPTED",
    "CLOSED"
  ]),
  treatmentActions: z.array(z.record(z.unknown())),
  resolvedAt: z.date().optional(),
  closureEvidence: z.array(z.record(z.unknown())),
  createdAt: z.date(),
  createdBy: z.string(),
  updatedAt: z.date(),
  rowVersion: z.number(),
});

export type MonitoringBreach = z.infer<typeof MonitoringBreachSchema>;
