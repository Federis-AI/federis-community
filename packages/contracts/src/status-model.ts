/**
 * Status Model for Component Health and Integration Verification
 *
 * Provides consistent status tracking across all integrations, providers,
 * and operational components in the Federis AI platform.
 */

import { z } from "zod/v3";

/**
 * Component status indicates the verification level and operational state
 */
export const ComponentStatus = {
  /** Demo mode - using mock data or in-memory providers */
  DEMO: "DEMO",
  /** Configuration present but not verified */
  CONFIGURED: "CONFIGURED",
  /** Successfully connected but not fully verified */
  CONNECTED: "CONNECTED",
  /** Fully verified and operational */
  VERIFIED: "VERIFIED",
  /** Connected but failing some health checks */
  DEGRADED: "DEGRADED",
  /** Configured but unreachable */
  UNAVAILABLE: "UNAVAILABLE",
} as const;

export type ComponentStatus = typeof ComponentStatus[keyof typeof ComponentStatus];

export const ComponentStatusSchema = z.enum([
  "DEMO",
  "CONFIGURED",
  "CONNECTED",
  "VERIFIED",
  "DEGRADED",
  "UNAVAILABLE",
]);

/**
 * Individual health check result
 */
export const StatusCheckSchema = z.object({
  checkId: z.string(),
  checkType: z.enum([
    "CONNECTIVITY",
    "AUTHENTICATION",
    "FEATURE_AVAILABILITY",
    "PERFORMANCE",
    "DATA_INTEGRITY",
    "SECURITY",
  ]),
  status: z.enum(["PASS", "FAIL", "WARNING", "SKIPPED"]),
  message: z.string(),
  timestamp: z.string(),
  durationMs: z.number().optional(),
  metadata: z.record(z.unknown()).optional(),
});

export type StatusCheck = z.infer<typeof StatusCheckSchema>;

/**
 * Component status with health check history
 */
export const ComponentStatusRecordSchema = z.object({
  componentId: z.string(),
  componentType: z.enum([
    "RETRIEVAL_PROVIDER",
    "INFERENCE_PROVIDER",
    "POLICY_ENGINE",
    "AUDIT_VAULT",
    "AUTH_PROVIDER",
    "EMBEDDING_PROVIDER",
    "GUARDRAILS_ENGINE",
    "HALLUCINATION_SHIELD",
    "TOKEN_VAULT",
    "OBSERVABILITY_SINK",
    "BACKUP_TARGET",
    "DATA_CONNECTOR",
    "MODEL_REGISTRY",
    "CONTROL_PLANE_STORE",
  ]),
  status: ComponentStatusSchema,
  lastCheckedAt: z.string().nullable(),
  lastVerifiedAt: z.string().nullable(),
  checks: z.array(StatusCheckSchema),
  statusReason: z.string().optional(),
  configuredAt: z.string().optional(),
  /** True when a probe of this component runs a live health check. */
  probeable: z.boolean().optional(),
});

export type ComponentStatusRecord = z.infer<typeof ComponentStatusRecordSchema>;

/**
 * Probe request to trigger live health check
 */
export const StatusProbeRequestSchema = z.object({
  componentId: z.string(),
  probeType: z.enum(["QUICK", "FULL", "DEEP"]).default("QUICK"),
  includeFeatureChecks: z.boolean().default(false),
});

export type StatusProbeRequest = z.infer<typeof StatusProbeRequestSchema>;

/**
 * Probe response with updated status
 */
export const StatusProbeResponseSchema = z.object({
  componentId: z.string(),
  previousStatus: ComponentStatusSchema,
  currentStatus: ComponentStatusSchema,
  checks: z.array(StatusCheckSchema),
  probedAt: z.string(),
  summary: z.string(),
  /** False when the component has no live check, so its status was left as it was. */
  probed: z.boolean().optional(),
});

export type StatusProbeResponse = z.infer<typeof StatusProbeResponseSchema>;

/**
 * Bulk status query response
 */
export const ComponentStatusesResponseSchema = z.object({
  components: z.array(ComponentStatusRecordSchema),
  summary: z.object({
    total: z.number(),
    demo: z.number(),
    configured: z.number(),
    connected: z.number(),
    verified: z.number(),
    degraded: z.number(),
    unavailable: z.number(),
  }),
  timestamp: z.string(),
});

export type ComponentStatusesResponse = z.infer<typeof ComponentStatusesResponseSchema>;

/**
 * Status transition event for audit
 */
export const StatusTransitionEventSchema = z.object({
  componentId: z.string(),
  fromStatus: ComponentStatusSchema,
  toStatus: ComponentStatusSchema,
  reason: z.string(),
  triggeredBy: z.enum(["MANUAL_PROBE", "PERIODIC_CHECK", "STARTUP_VALIDATION", "CONFIGURATION_CHANGE"]),
  timestamp: z.string(),
  metadata: z.record(z.unknown()).optional(),
});

export type StatusTransitionEvent = z.infer<typeof StatusTransitionEventSchema>;

/**
 * Helper function to determine if status indicates operational readiness
 */
export function isOperational(status: ComponentStatus): boolean {
  return status === ComponentStatus.VERIFIED || status === ComponentStatus.CONNECTED;
}

/**
 * Helper function to determine if status indicates potential issues
 */
export function hasIssues(status: ComponentStatus): boolean {
  return status === ComponentStatus.DEGRADED || status === ComponentStatus.UNAVAILABLE;
}

/**
 * Helper function to determine if status indicates demo/non-production mode
 */
export function isProductionMode(status: ComponentStatus): boolean {
  return status !== ComponentStatus.DEMO;
}

/**
 * Status severity for sorting and alerting
 */
export function getStatusSeverity(status: ComponentStatus): number {
  const severityMap: Record<ComponentStatus, number> = {
    UNAVAILABLE: 5,
    DEGRADED: 4,
    CONFIGURED: 3,
    DEMO: 2,
    CONNECTED: 1,
    VERIFIED: 0,
  };
  return severityMap[status];
}

/**
 * Status display metadata
 */
export function getStatusMetadata(status: ComponentStatus): {
  label: string;
  color: string;
  icon: string;
  description: string;
} {
  const metadata: Record<ComponentStatus, { label: string; color: string; icon: string; description: string }> = {
    DEMO: {
      label: "Demo",
      color: "gray",
      icon: "⚙️",
      description: "Using mock data or in-memory providers",
    },
    CONFIGURED: {
      label: "Configured",
      color: "blue",
      icon: "📝",
      description: "Configuration present but not verified",
    },
    CONNECTED: {
      label: "Connected",
      color: "cyan",
      icon: "🔗",
      description: "Successfully connected but not fully verified",
    },
    VERIFIED: {
      label: "Verified",
      color: "green",
      icon: "✓",
      description: "Fully verified and operational",
    },
    DEGRADED: {
      label: "Degraded",
      color: "orange",
      icon: "⚠️",
      description: "Connected but failing some health checks",
    },
    UNAVAILABLE: {
      label: "Unavailable",
      color: "red",
      icon: "✗",
      description: "Configured but unreachable",
    },
  };
  return metadata[status];
}
