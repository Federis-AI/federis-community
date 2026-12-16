import { z } from "zod/v3";

export const GovernedActionRiskTierSchema = z.enum([
  "LOW",
  "MEDIUM",
  "HIGH",
  "CRITICAL"
]);
export type GovernedActionRiskTier = z.infer<typeof GovernedActionRiskTierSchema>;

export const GovernedActionStatusSchema = z.enum([
  "PENDING_APPROVAL",
  "READY",
  "EXECUTING",
  "SUCCEEDED",
  "FAILED",
  "REJECTED",
  "BLOCKED",
  "EXPIRED"
]);
export type GovernedActionStatus = z.infer<typeof GovernedActionStatusSchema>;

export const GovernedActionParameterRuleSchema = z.object({
  type: z.enum(["string", "number", "boolean"]),
  required: z.boolean().default(false),
  sensitive: z.boolean().default(false),
  allowedValues: z.array(z.union([z.string(), z.number(), z.boolean()])).max(200).optional(),
  pattern: z.string().max(500).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  maxLength: z.number().int().positive().max(100_000).optional()
}).superRefine((value, context) => {
  if (value.pattern && value.type !== "string") {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "pattern is valid only for string parameters" });
  }
  if (value.maxLength && value.type !== "string") {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "maxLength is valid only for string parameters" });
  }
  if ((value.minimum !== undefined || value.maximum !== undefined) && value.type !== "number") {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "minimum and maximum are valid only for numeric parameters" });
  }
  if (value.minimum !== undefined && value.maximum !== undefined && value.minimum > value.maximum) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "minimum must not exceed maximum" });
  }
});
export type GovernedActionParameterRule = z.infer<typeof GovernedActionParameterRuleSchema>;

export const GovernedActionDefinitionSchema = z.object({
  actionId: z.string().min(3).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/),
  tenantId: z.string().min(1),
  displayName: z.string().min(3).max(200),
  description: z.string().min(10).max(2_000),
  riskTier: GovernedActionRiskTierSchema,
  executorRef: z.string().min(1).max(160),
  allowedRoles: z.array(z.string().min(1).max(100)).min(1).max(100),
  approvalRoles: z.array(z.string().min(1).max(100)).max(100).default([]),
  approvalsRequired: z.number().int().min(0).max(3).default(0),
  parameterRules: z.record(z.string().min(1).max(100), GovernedActionParameterRuleSchema).default({}),
  allowAdditionalParameters: z.boolean().default(false),
  executionEnabled: z.boolean().default(true),
  timeoutMs: z.number().int().min(100).max(300_000).default(30_000),
  createdBy: z.string().min(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type GovernedActionDefinition = z.infer<typeof GovernedActionDefinitionSchema>;

export const GovernedActionDefinitionCreateSchema = GovernedActionDefinitionSchema.omit({
  tenantId: true,
  createdBy: true,
  createdAt: true,
  updatedAt: true
});
export type GovernedActionDefinitionCreate = z.input<typeof GovernedActionDefinitionCreateSchema>;

export const GovernedActionRequestCreateSchema = z.object({
  actionId: z.string().min(3).max(160),
  purpose: z.string().min(10).max(1_000),
  parameters: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().min(8).max(200),
  expiresInSeconds: z.number().int().min(30).max(86_400).default(900)
});
export type GovernedActionRequestCreate = z.input<typeof GovernedActionRequestCreateSchema>;

export const GovernedActionApprovalSchema = z.object({
  approvalId: z.string(),
  requestId: z.string(),
  tenantId: z.string(),
  approverUserId: z.string(),
  decision: z.enum(["APPROVED", "REJECTED"]),
  reason: z.string().min(10).max(1_000),
  decidedAt: z.string().datetime()
});
export type GovernedActionApproval = z.infer<typeof GovernedActionApprovalSchema>;

export const GovernedActionDecisionSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
  reason: z.string().min(10).max(1_000)
});
export type GovernedActionDecision = z.infer<typeof GovernedActionDecisionSchema>;

export const GovernedActionReceiptSchema = z.object({
  receiptId: z.string(),
  requestId: z.string(),
  actionId: z.string(),
  tenantId: z.string(),
  executorRef: z.string(),
  outcome: z.enum(["SUCCEEDED", "FAILED"]),
  parameterHash: z.string(),
  downstreamReceiptId: z.string().optional(),
  resultMetadata: z.record(z.string(), z.unknown()).default({}),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime(),
  durationMs: z.number().int().nonnegative(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional()
});
export type GovernedActionReceipt = z.infer<typeof GovernedActionReceiptSchema>;

export const GovernedActionRequestSchema = z.object({
  requestId: z.string(),
  tenantId: z.string(),
  actionId: z.string(),
  requesterUserId: z.string(),
  requesterRoles: z.array(z.string()),
  purpose: z.string(),
  parameters: z.record(z.string(), z.unknown()),
  parameterHash: z.string(),
  idempotencyKey: z.string(),
  status: GovernedActionStatusSchema,
  approvalsRequired: z.number().int().min(0).max(3),
  approvals: z.array(GovernedActionApprovalSchema).default([]),
  policyReasons: z.array(z.string()).default([]),
  receipt: GovernedActionReceiptSchema.optional(),
  requestedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type GovernedActionRequest = z.infer<typeof GovernedActionRequestSchema>;

export const GovernedActionControlStateSchema = z.object({
  tenantId: z.string(),
  executionEnabled: z.boolean(),
  reason: z.string().min(10).max(1_000),
  changedBy: z.string(),
  changedAt: z.string().datetime()
});
export type GovernedActionControlState = z.infer<typeof GovernedActionControlStateSchema>;

export const GovernedActionKillSwitchMutationSchema = z.object({
  executionEnabled: z.boolean(),
  reason: z.string().min(10).max(1_000)
});
export type GovernedActionKillSwitchMutation = z.infer<typeof GovernedActionKillSwitchMutationSchema>;
