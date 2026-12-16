/**
 * Source Trust Workflow Model
 *
 * Provides quarantine, approval, rejection, and revocation for document sources.
 */

import { z } from "zod/v3";

/**
 * Source trust status enum
 */
export const SourceTrustStatus = {
  PENDING: "PENDING",
  QUARANTINED: "QUARANTINED",
  REVIEWED: "REVIEWED",
  APPROVED: "APPROVED",
  REJECTED: "REJECTED",
  REVOKED: "REVOKED",
} as const;

export type SourceTrustStatus =
  (typeof SourceTrustStatus)[keyof typeof SourceTrustStatus];

export const SourceTrustStatusSchema = z.enum([
  "PENDING",
  "QUARANTINED",
  "REVIEWED",
  "APPROVED",
  "REJECTED",
  "REVOKED",
]);

/**
 * Risk level enum
 */
export const SourceRiskLevel = {
  LOW: "LOW",
  MEDIUM: "MEDIUM",
  HIGH: "HIGH",
  CRITICAL: "CRITICAL",
} as const;

export type SourceRiskLevel =
  (typeof SourceRiskLevel)[keyof typeof SourceRiskLevel];

export const SourceRiskLevelSchema = z.enum([
  "LOW",
  "MEDIUM",
  "HIGH",
  "CRITICAL",
]);

/**
 * Document source with trust information
 */
export const DocumentSourceTrustSchema = z.object({
  sourceId: z.string(),
  sourceName: z.string(),
  sourceType: z.string(),
  trustStatus: SourceTrustStatusSchema,
  trustScore: z.number().min(0).max(1),
  riskLevel: SourceRiskLevelSchema,
  reviewerId: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  approvalAt: z.string().nullable(),
  quarantineReason: z.string().nullable(),
  rejectionReason: z.string().nullable(),
  revocationReason: z.string().nullable(),
  requiresMakerChecker: z.boolean(),
  approvalCount: z.number(),
  classification: z.string(),
  // A source registered without an explicit tenant is a platform-wide
  // resource, not an orphaned record — null here, not a sentinel string.
  tenantId: z.string().nullable(),
  createdAt: z.string(),
});

export type DocumentSourceTrust = z.infer<typeof DocumentSourceTrustSchema>;

/**
 * Trust transition record
 */
export const SourceTrustTransitionSchema = z.object({
  transitionId: z.string(),
  sourceId: z.string(),
  fromStatus: SourceTrustStatusSchema,
  toStatus: SourceTrustStatusSchema,
  reviewerId: z.string(),
  reviewerRole: z.string().optional(),
  reason: z.string(),
  metadata: z.record(z.unknown()).optional(),
  createdAt: z.string(),
  tenantId: z.string().optional(),
});

export type SourceTrustTransition = z.infer<
  typeof SourceTrustTransitionSchema
>;

/**
 * Quarantine source request
 */
export const QuarantineSourceRequestSchema = z.object({
  sourceId: z.string(),
  reason: z.string().min(10).max(500),
  riskLevel: SourceRiskLevelSchema,
});

export type QuarantineSourceRequest = z.infer<
  typeof QuarantineSourceRequestSchema
>;

/**
 * Review source request
 */
export const ReviewSourceRequestSchema = z.object({
  sourceId: z.string(),
  reviewNotes: z.string().min(10).max(1000),
  recommendApproval: z.boolean(),
});

export type ReviewSourceRequest = z.infer<typeof ReviewSourceRequestSchema>;

/**
 * Approve source request
 */
export const ApproveSourceRequestSchema = z.object({
  sourceId: z.string(),
  approvalNotes: z.string().min(10).max(500),
  trustScore: z.number().min(0).max(1).optional(),
});

export type ApproveSourceRequest = z.infer<typeof ApproveSourceRequestSchema>;

/**
 * Reject source request
 */
export const RejectSourceRequestSchema = z.object({
  sourceId: z.string(),
  rejectionReason: z.string().min(20).max(1000),
  permanent: z.boolean().default(false),
});

export type RejectSourceRequest = z.infer<typeof RejectSourceRequestSchema>;

/**
 * Revoke source request
 */
export const RevokeSourceRequestSchema = z.object({
  sourceId: z.string(),
  revocationReason: z.string().min(20).max(1000),
  notifyOwner: z.boolean().default(true),
  quarantineExistingData: z.boolean().default(true),
});

export type RevokeSourceRequest = z.infer<typeof RevokeSourceRequestSchema>;

/**
 * Quarantine queue response
 */
export const QuarantineQueueResponseSchema = z.object({
  sources: z.array(DocumentSourceTrustSchema),
  total: z.number(),
  summary: z.object({
    critical: z.number(),
    high: z.number(),
    medium: z.number(),
    low: z.number(),
    needingReview: z.number(),
    needingApproval: z.number(),
  }),
});

export type QuarantineQueueResponse = z.infer<
  typeof QuarantineQueueResponseSchema
>;

/**
 * Trust history response
 */
export const TrustHistoryResponseSchema = z.object({
  sourceId: z.string(),
  sourceName: z.string(),
  currentStatus: SourceTrustStatusSchema,
  transitions: z.array(SourceTrustTransitionSchema),
});

export type TrustHistoryResponse = z.infer<typeof TrustHistoryResponseSchema>;

/**
 * Trust workflow action response
 */
export const TrustWorkflowActionResponseSchema = z.object({
  sourceId: z.string(),
  previousStatus: SourceTrustStatusSchema,
  newStatus: SourceTrustStatusSchema,
  transitionId: z.string(),
  message: z.string(),
  requiresAdditionalApproval: z.boolean().optional(),
  approvalCount: z.number().optional(),
});

export type TrustWorkflowActionResponse = z.infer<
  typeof TrustWorkflowActionResponseSchema
>;

/**
 * Helper: Get status color
 */
export function getTrustStatusColor(
  status: SourceTrustStatus
): "gray" | "orange" | "blue" | "green" | "red" | "darkred" {
  switch (status) {
    case "PENDING":
      return "gray";
    case "QUARANTINED":
      return "orange";
    case "REVIEWED":
      return "blue";
    case "APPROVED":
      return "green";
    case "REJECTED":
      return "red";
    case "REVOKED":
      return "darkred";
    default:
      return "gray";
  }
}

/**
 * Helper: Get risk level color
 */
export function getRiskLevelColor(
  risk: SourceRiskLevel
): "green" | "yellow" | "orange" | "red" {
  switch (risk) {
    case "LOW":
      return "green";
    case "MEDIUM":
      return "yellow";
    case "HIGH":
      return "orange";
    case "CRITICAL":
      return "red";
    default:
      return "yellow";
  }
}

/**
 * Helper: Check if transition is valid
 */
export function isValidTrustTransition(
  from: SourceTrustStatus,
  to: SourceTrustStatus
): boolean {
  const validTransitions: Record<SourceTrustStatus, SourceTrustStatus[]> = {
    PENDING: ["QUARANTINED", "APPROVED"],
    QUARANTINED: ["REVIEWED", "REJECTED"],
    REVIEWED: ["APPROVED", "REJECTED"],
    APPROVED: ["REVOKED"],
    REJECTED: [],
    REVOKED: [],
  };

  return validTransitions[from]?.includes(to) ?? false;
}

/**
 * Helper: Get status label
 */
export function getTrustStatusLabel(status: SourceTrustStatus): string {
  switch (status) {
    case "PENDING":
      return "Pending Review";
    case "QUARANTINED":
      return "Quarantined";
    case "REVIEWED":
      return "Reviewed";
    case "APPROVED":
      return "Approved";
    case "REJECTED":
      return "Rejected";
    case "REVOKED":
      return "Revoked";
    default:
      return status;
  }
}

/**
 * Helper: Get risk level label
 */
export function getRiskLevelLabel(risk: SourceRiskLevel): string {
  return risk.charAt(0) + risk.slice(1).toLowerCase();
}
