import { z } from "zod/v3";

export const AdmissionGateSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  gateRef: z.string(),
  releaseManifestId: z.string().uuid(),
  deploymentId: z.string().uuid().optional(),
  environment: z.enum(["DEVELOPMENT", "STAGING", "PRODUCTION", "DR_FAILOVER"]),
  admissionSnapshotId: z.string().uuid().optional(),
  gateChecklist: z.record(z.unknown()),
  validationStatus: z.enum(["VALID", "INVALID", "STALE", "EXPIRED", "NOT_REQUIRED"]),
  approvalStatus: z.enum(["APPROVED", "CONDITIONALLY_APPROVED", "PENDING", "REJECTED", "EXPIRED"]),
  attestationStatus: z.enum(["COMPLETE", "PARTIAL", "MISSING", "EXPIRED"]),
  exceptionStatus: z.enum(["NONE", "ACTIVE", "EXPIRED", "REVOKED"]),
  policyStatus: z.enum(["COMPLIANT", "VIOLATION_DETECTED", "ERROR", "UNKNOWN"]),
  admissionDecision: z.enum(["ALLOW", "ALLOW_WITH_CONDITIONS", "REQUIRE_HUMAN_REVIEW", "DENY", "CONTAIN"]),
  decisionRationale: z.string(),
  decisionTimestamp: z.date(),
  decisionById: z.string(),
  restrictions: z.record(z.unknown()),
  conditions: z.array(z.record(z.unknown())),
  monitoringRequirements: z.record(z.unknown()),
  humanReviewRequired: z.boolean(),
  humanReviewCaseId: z.string().uuid().optional(),
  validFrom: z.date(),
  validUntil: z.date().optional(),
  revokedAt: z.date().optional(),
  revocationReason: z.string().optional(),
  evidenceRefs: z.array(z.record(z.unknown())),
  createdAt: z.date(),
  rowVersion: z.number(),
});

export type AdmissionGate = z.infer<typeof AdmissionGateSchema>;

export const RollbackPlanSchema = z
  .object({
    procedure: z.string().trim().min(10),
    rollbackToVersionId: z.string().uuid().optional(),
    triggers: z.array(z.string().min(1)).min(1)
  })
  .strict();
export type RollbackPlan = z.infer<typeof RollbackPlanSchema>;

/** Release types a Model Factory deploy writes itself; the console form offers the others. */
export const DEPLOY_WRITTEN_RELEASE_TYPES: readonly string[] = ["INITIAL_RELEASE", "UPDATE"];

export const ReleaseManifestSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  manifestRef: z.string(),
  modelId: z.string().uuid(),
  modelVersionId: z.string().uuid(),
  useCaseId: z.string().uuid().optional(),
  releaseType: z.enum(["INITIAL_RELEASE", "UPDATE", "HOTFIX", "ROLLBACK", "MIGRATION", "REACTIVATION", "DECOMMISSIONING"]),
  /** Null when the deploy did not know it (a model pulled from its source; migration 0143). */
  artifactDigest: z.string().nullable(),
  artifactUri: z.string(),
  runtimeManifest: z.record(z.unknown()),
  dependencyManifest: z.record(z.unknown()),
  configurationManifest: z.record(z.unknown()),
  securityManifest: z.record(z.unknown()),
  dataManifest: z.record(z.unknown()),
  attestationBundle: z.record(z.unknown()),
  /** §36: how to return to the previous release if this one fails. Required before production admission. */
  // As recorded: a Model Factory deploy states the previous version and no
  // trigger of its own, so the stored plan may have none (a hand-entered one
  // needs at least one, RollbackPlanSchema).
  rollbackPlan: RollbackPlanSchema.extend({ triggers: z.array(z.string().min(1)) }).nullable().optional(),
  approvalRequestId: z.string().uuid().optional(),
  approvedAt: z.date().optional(),
  approvedById: z.string().optional(),
  approvalDigest: z.string().optional(),
  createdAt: z.date(),
  createdBy: z.string(),
  rowVersion: z.number(),
});

export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;
