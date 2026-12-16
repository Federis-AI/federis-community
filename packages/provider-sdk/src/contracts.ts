import { z } from "zod/v3";

export const ProviderHealthStatusSchema = z.enum([
  "HEALTHY",
  "DEGRADED",
  "UNAVAILABLE"
]);
export type ProviderHealthStatus = z.infer<typeof ProviderHealthStatusSchema>;

export const ProviderRuntimeStatusSchema = z.enum([
  "CONFIGURED",
  "CONNECTED",
  "VERIFIED",
  "DEGRADED",
  "UNAVAILABLE"
]);
export type ProviderRuntimeStatus = z.infer<typeof ProviderRuntimeStatusSchema>;

export const ProviderDescriptorSchema = z.object({
  id: z.string().min(1).max(160),
  kind: z.string().min(1).max(100),
  displayName: z.string().min(1).max(200),
  version: z.string().min(1).max(100),
  implementation: z.string().min(1).max(200),
  capabilities: z.array(z.string().min(1).max(160)).min(1).max(200),
  deploymentProfiles: z.array(z.string().min(1).max(100)).min(1).max(50),
  licenseId: z.string().min(1).max(100),
  external: z.boolean(),
  evidenceTypes: z.array(z.string().min(1).max(160)).default([])
});
export type ProviderDescriptor = z.infer<typeof ProviderDescriptorSchema>;

export const ProviderHealthSchema = z.object({
  status: ProviderHealthStatusSchema,
  runtimeStatus: ProviderRuntimeStatusSchema,
  checkedAt: z.string().datetime(),
  latencyMs: z.number().int().nonnegative().optional(),
  version: z.string().min(1).max(100).optional(),
  reasons: z.array(z.string().min(1).max(1_000)).default([]),
  details: z.record(z.string(), z.unknown()).default({})
});
export type ProviderHealth = z.infer<typeof ProviderHealthSchema>;

export const ProviderExecutionContextSchema = z.object({
  tenantId: z.string().min(1).max(200),
  actorId: z.string().min(1).max(200),
  requestId: z.string().min(1).max(200),
  traceId: z.string().min(1).max(200),
  operationId: z.string().min(1).max(200),
  idempotencyKey: z.string().min(8).max(300),
  region: z.string().min(1).max(100).optional(),
  classification: z.string().min(1).max(100).optional(),
  purpose: z.string().min(1).max(1_000),
  deadline: z.string().datetime().optional(),
  metadata: z.record(z.string(), z.unknown()).default({})
});
export type ProviderExecutionContext = z.infer<
  typeof ProviderExecutionContextSchema
>;

export const ProviderEvidenceSchema = z.object({
  evidenceId: z.string().min(1).max(200),
  providerId: z.string().min(1).max(160),
  operationId: z.string().min(1).max(200),
  tenantId: z.string().min(1).max(200),
  evidenceType: z.string().min(1).max(160),
  collectedAt: z.string().datetime(),
  contentHash: z.string().min(1).max(300),
  uri: z.string().min(1).max(2_000).optional(),
  verified: z.boolean(),
  expiresAt: z.string().datetime().optional(),
  metadata: z.record(z.string(), z.unknown()).default({})
});
export type ProviderEvidence = z.infer<typeof ProviderEvidenceSchema>;

export const ProviderErrorCodeSchema = z.enum([
  "CONFIGURATION_INVALID",
  "AUTHENTICATION_FAILED",
  "AUTHORIZATION_DENIED",
  "RESOURCE_NOT_FOUND",
  "RESOURCE_CONFLICT",
  "RATE_LIMITED",
  "DEPENDENCY_UNAVAILABLE",
  "TIMEOUT",
  "UNSUPPORTED_OPERATION",
  "VERIFICATION_FAILED",
  "INTERNAL_ERROR"
]);
export type ProviderErrorCode = z.infer<typeof ProviderErrorCodeSchema>;

export const ProviderErrorDetailsSchema = z.object({
  code: ProviderErrorCodeSchema,
  providerId: z.string().min(1).max(160),
  retryable: z.boolean(),
  safeMessage: z.string().min(1).max(1_000),
  retryAfterMs: z.number().int().nonnegative().optional(),
  metadata: z.record(z.string(), z.unknown()).default({})
});
export type ProviderErrorDetails = z.infer<typeof ProviderErrorDetailsSchema>;

export class FederisProviderError extends Error {
  public readonly details: ProviderErrorDetails;

  public constructor(details: ProviderErrorDetails, options?: ErrorOptions) {
    const parsed = ProviderErrorDetailsSchema.parse(details);
    super(parsed.safeMessage, options);
    this.name = "FederisProviderError";
    this.details = parsed;
  }
}

export interface FederisProvider<
  Request,
  Result,
  Evidence extends ProviderEvidence = ProviderEvidence
> {
  readonly descriptor: ProviderDescriptor;
  validateConfiguration(): Promise<void>;
  health(): Promise<ProviderHealth>;
  execute(request: Request, context: ProviderExecutionContext): Promise<Result>;
  collectEvidence(
    result: Result,
    context: ProviderExecutionContext
  ): Promise<Evidence[]>;
  reconcile(
    desiredStateId: string,
    context: ProviderExecutionContext
  ): Promise<Result>;
}

export type ProviderConformanceResult = {
  providerId: string;
  checkedAt: string;
  passed: boolean;
  checks: Array<{
    name: string;
    passed: boolean;
    detail?: string;
  }>;
};
