import { z } from "zod/v3";

export const ModelTypeSchema = z.enum([
  "STATISTICAL",
  "ML",
  "RULES",
  "SCORECARD",
  "SPREADSHEET",
  "AI_GENERATIVE",
  "FOUNDATION_MODEL",
  "HYBRID",
  "OTHER",
]);

export const ModelOriginSchema = z.enum([
  "INTERNAL",
  "VENDOR",
  "HYBRID",
  "OPEN_SOURCE",
]);

export const ModelLifecycleStateSchema = z.enum([
  "PROPOSED",
  "UNDER_DEVELOPMENT",
  "VALIDATION_PENDING",
  "APPROVAL_PENDING",
  "APPROVED",
  "DEPLOYMENT_PENDING",
  "ACTIVE",
  "RESTRICTED",
  "SUSPENDED",
  "INACTIVE",
  "DECOMMISSIONED",
  "MATERIAL_CHANGE_PENDING",
  "REJECTED",
]);

export const MRMFModelSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  modelCatalogId: z.string().uuid(),
  logicalId: z.string().min(1),
  modelType: ModelTypeSchema,
  taxonomyVersionId: z.string().uuid().optional(),
  origin: ModelOriginSchema,
  currentVersionId: z.string().uuid().optional(),
  ownerUserId: z.string(),
  developerUserId: z.string().optional(),
  businessLine: z.string().optional(),
  criticalProcess: z.string().optional(),
  description: z.string().optional(),
  intendedUse: z.string(),
  limitations: z.string().optional(),
  prohibitedUses: z.array(z.record(z.unknown())),
  lifecycleState: ModelLifecycleStateSchema,
  governanceStatus: z.enum([
    "INCOMPLETE",
    "PENDING_REVIEW",
    "APPROVED",
    "REJECTED",
    "ARCHIVED",
  ]),
  createdAt: z.date(),
  createdBy: z.string(),
  updatedAt: z.date(),
  rowVersion: z.number(),
});

export type MRMFModel = z.infer<typeof MRMFModelSchema>;

export const ModelUseCaseSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  modelId: z.string().uuid(),
  useCaseCode: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  decisionType: z.enum(["ADVISORY", "INFLUENTIAL", "DETERMINATIVE"]),
  customerFacing: z.boolean(),
  approvedChannels: z.array(z.record(z.unknown())),
  permittedUsers: z.array(z.string()),
  permittedRoles: z.array(z.string()),
  humanOversightMode: z.enum([
    "HUMAN_IN_LOOP",
    "HUMAN_ON_LOOP",
    "HUMAN_IN_COMMAND",
  ]),
  confirmationRequired: z.boolean(),
  createdAt: z.date(),
  createdBy: z.string(),
  updatedAt: z.date(),
  rowVersion: z.number(),
  /** Set once retired: the use case then no longer decides how answers are overseen (migration 0139). */
  retiredAt: z.date().nullable().optional(),
  retiredBy: z.string().nullable().optional(),
  retirementReason: z.string().nullable().optional(),
});

export type ModelUseCase = z.infer<typeof ModelUseCaseSchema>;

/**
 * What registering or editing a use case takes. Its id on the model (the use
 * case code) is never typed: the ledger derives it from the name when the use
 * case is registered (record-codes.ts), and it never changes.
 */
export const UseCaseInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).optional(),
    decisionType: ModelUseCaseSchema.shape.decisionType,
    customerFacing: z.boolean(),
    approvedChannels: z.array(z.object({ channel: z.string().trim().min(1).max(100) }).strict()).max(50),
    permittedUsers: z.array(z.string().trim().min(1).max(200)).max(200),
    permittedRoles: z.array(z.string().trim().min(1).max(100)).max(50),
    humanOversightMode: ModelUseCaseSchema.shape.humanOversightMode,
    confirmationRequired: z.boolean()
  })
  .strict();
export const UseCaseChangeSchema = UseCaseInputSchema;
export type UseCaseChange = z.infer<typeof UseCaseChangeSchema>;

/** Retiring a use case says why (kept in its record and the audit trail). */
export const UseCaseRetirementSchema = z.object({ reason: z.string().trim().min(10).max(2000) }).strict();

export const GovernedDeploymentSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  modelVersionId: z.string().uuid(),
  useCaseId: z.string().uuid().optional(),
  environment: z.enum(["DEVELOPMENT", "STAGING", "PRODUCTION", "DR_FAILOVER"]),
  deploymentManifest: z.record(z.unknown()),
  releaseManifestRef: z.string().optional(),
  deployedAt: z.date().optional(),
  deployedById: z.string().optional(),
  rolloutStrategy: z.enum([
    "IMMEDIATE",
    "CANARY",
    "BLUE_GREEN",
    "PARALLEL",
  ]),
  rollbackTargetId: z.string().uuid().optional(),
  currentStatus: z.enum([
    "PENDING",
    "ACTIVATING",
    "ACTIVE",
    "SCALING",
    "CONTAINED",
    "ROLLING_BACK",
    "INACTIVE",
    "FAILED",
  ]),
  terminationAt: z.date().optional(),
  createdAt: z.date(),
  createdBy: z.string(),
  updatedAt: z.date(),
  rowVersion: z.number(),
});

export type GovernedDeployment = z.infer<typeof GovernedDeploymentSchema>;

export const ModelDependencySchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().min(1),
  sourceModelId: z.string().uuid(),
  targetModelId: z.string().uuid().optional(),
  targetDatasetId: z.string().optional(),
  targetProviderId: z.string().optional(),
  targetSystemId: z.string().optional(),
  dependencyType: z.enum([
    "INPUT",
    "MODEL",
    "DATASET",
    "PROVIDER",
    "SYSTEM",
    "OTHER",
  ]),
  criticality: z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"]),
  substitutionAvailable: z.boolean(),
  substitutionModelId: z.string().uuid().optional(),
  description: z.string().optional(),
  effectiveFrom: z.date(),
  effectiveUntil: z.date().optional(),
  createdAt: z.date(),
  createdBy: z.string(),
  rowVersion: z.number(),
});

export type ModelDependency = z.infer<typeof ModelDependencySchema>;
