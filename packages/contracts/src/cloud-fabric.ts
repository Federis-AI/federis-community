import { z } from "zod/v3";

import { ComponentStatusSchema } from "./status-model.js";

export const HardwareAssetLifecycleStatusSchema = z.enum([
  "DISCOVERED",
  "AVAILABLE",
  "RESERVED",
  "PROVISIONING",
  "ACTIVE",
  "MAINTENANCE",
  "QUARANTINED",
  "SANITISING",
  "RETIRED"
]);
export type HardwareAssetLifecycleStatus = z.infer<
  typeof HardwareAssetLifecycleStatusSchema
>;

export const HardwarePowerStateSchema = z.enum([
  "ON",
  "OFF",
  "POWERING_ON",
  "POWERING_OFF",
  "UNKNOWN"
]);
export type HardwarePowerState = z.infer<typeof HardwarePowerStateSchema>;

export const HardwareHealthSchema = z.enum([
  "OK",
  "WARNING",
  "CRITICAL",
  "UNKNOWN"
]);
export type HardwareHealth = z.infer<typeof HardwareHealthSchema>;

export const HardwareProcessorSummarySchema = z.object({
  model: z.string().min(1).max(300).optional(),
  count: z.number().int().nonnegative().optional(),
  cores: z.number().int().nonnegative().optional(),
  threads: z.number().int().nonnegative().optional()
});
export type HardwareProcessorSummary = z.infer<
  typeof HardwareProcessorSummarySchema
>;

export const HardwareMemorySummarySchema = z.object({
  totalGiB: z.number().nonnegative().optional(),
  status: HardwareHealthSchema
});
export type HardwareMemorySummary = z.infer<typeof HardwareMemorySummarySchema>;

export const HardwareFirmwareObservationSchema = z.object({
  component: z.string().min(1).max(160),
  version: z.string().min(1).max(300),
  observedAt: z.string().datetime(),
  approved: z.boolean().default(false),
  evidenceRef: z.string().min(1).max(2_000).optional()
});
export type HardwareFirmwareObservation = z.infer<
  typeof HardwareFirmwareObservationSchema
>;

export const HardwareComponentKindSchema = z.enum([
  "PROCESSOR",
  "MEMORY",
  "STORAGE",
  "NETWORK",
  "ACCELERATOR",
  "TPM"
]);
export type HardwareComponentKind = z.infer<typeof HardwareComponentKindSchema>;

export const HardwareComponentObservationSchema = z.object({
  componentId: z.string().min(1).max(300),
  kind: HardwareComponentKindSchema,
  providerResourceId: z.string().min(1).max(500).optional(),
  manufacturer: z.string().min(1).max(300).optional(),
  model: z.string().min(1).max(300).optional(),
  serialNumber: z.string().min(1).max(300).optional(),
  firmwareVersion: z.string().min(1).max(300).optional(),
  capacityBytes: z.number().int().nonnegative().optional(),
  memoryGiB: z.number().nonnegative().optional(),
  cores: z.number().int().nonnegative().optional(),
  threads: z.number().int().nonnegative().optional(),
  speedMbps: z.number().nonnegative().optional(),
  macAddresses: z.array(z.string().min(1).max(100)).default([]),
  health: HardwareHealthSchema,
  metadata: z.record(z.string(), z.unknown()).default({})
});
export type HardwareComponentObservation = z.infer<
  typeof HardwareComponentObservationSchema
>;

export const HardwareDiscoveryCompletenessSchema = z.enum([
  "COMPLETE",
  "PARTIAL",
  "NOT_REPORTED"
]);
export type HardwareDiscoveryCompleteness = z.infer<
  typeof HardwareDiscoveryCompletenessSchema
>;

export const HardwareSecurityPostureSchema = z.object({
  secureBoot: z.enum(["ENABLED", "DISABLED", "UNKNOWN"]),
  trustedPlatformModule: z.enum(["PRESENT", "ABSENT", "UNKNOWN"]),
  firmwareCompliance: z.enum(["NOT_ASSESSED", "COMPLIANT", "NON_COMPLIANT"]),
  attestation: z.enum(["NOT_ASSESSED", "VERIFIED", "FAILED"]),
  findings: z.array(z.string().min(1).max(500)).default([]),
  observedAt: z.string().datetime()
});
export type HardwareSecurityPosture = z.infer<
  typeof HardwareSecurityPostureSchema
>;

export const HardwareFirmwarePolicyRuleResultSchema = z.object({
  ruleId: z.string().min(1).max(200),
  target: z.string().min(1).max(100),
  outcome: z.enum(["PASS", "FAIL", "NOT_APPLICABLE"]),
  matchedComponentIds: z.array(z.string().min(1).max(300)).default([]),
  observedVersions: z.array(z.string().min(1).max(300)).default([]),
  finding: z.string().min(1).max(500).optional()
});
export type HardwareFirmwarePolicyRuleResult = z.infer<
  typeof HardwareFirmwarePolicyRuleResultSchema
>;

export const HardwareFirmwarePolicyEvaluationSchema = z.object({
  catalogId: z.string().min(1).max(200),
  catalogRevision: z.string().min(1).max(200),
  catalogHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  outcome: z.enum(["NOT_ASSESSED", "COMPLIANT", "NON_COMPLIANT"]),
  evaluatedAt: z.string().datetime(),
  rules: z.array(HardwareFirmwarePolicyRuleResultSchema).max(10_000)
});
export type HardwareFirmwarePolicyEvaluation = z.infer<
  typeof HardwareFirmwarePolicyEvaluationSchema
>;

export const HardwareNetworkPurposeSchema = z.enum([
  "BMC",
  "PROVISIONING",
  "CONTROL_PLANE",
  "WORKLOAD",
  "STORAGE",
  "GPU_FABRIC"
]);
export type HardwareNetworkPurpose = z.infer<
  typeof HardwareNetworkPurposeSchema
>;

export const HardwareRackPlacementSchema = z.object({
  rackId: z.string().min(1).max(200),
  unitStart: z.number().int().min(1).max(100),
  unitHeight: z.number().int().min(1).max(100)
});
export type HardwareRackPlacement = z.infer<typeof HardwareRackPlacementSchema>;

export const HardwarePowerFeedAttachmentSchema = z.object({
  feedId: z.string().min(1).max(200),
  pduId: z.string().min(1).max(200),
  outletId: z.string().min(1).max(200),
  redundancyGroup: z.string().min(1).max(100).optional()
});
export type HardwarePowerFeedAttachment = z.infer<
  typeof HardwarePowerFeedAttachmentSchema
>;

export const HardwareNetworkPortAttachmentSchema = z.object({
  portId: z.string().min(1).max(200),
  componentId: z.string().min(1).max(300).optional(),
  purpose: HardwareNetworkPurposeSchema,
  networkZone: z.string().min(1).max(200),
  switchId: z.string().min(1).max(200),
  switchPort: z.string().min(1).max(200),
  redundancyGroup: z.string().min(1).max(100).optional()
});
export type HardwareNetworkPortAttachment = z.infer<
  typeof HardwareNetworkPortAttachmentSchema
>;

export const HardwareFailureDomainSchema = z.object({
  kind: z.enum([
    "REGION",
    "AVAILABILITY_ZONE",
    "SITE",
    "ROOM",
    "ROW",
    "RACK",
    "POWER",
    "NETWORK"
  ]),
  value: z.string().min(1).max(200)
});
export type HardwareFailureDomain = z.infer<typeof HardwareFailureDomainSchema>;

const AssignedHardwareTopologySchema = z.object({
  status: z.literal("ASSIGNED"),
  catalogId: z.string().min(1).max(200),
  catalogRevision: z.string().min(1).max(200),
  catalogHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  assignedAt: z.string().datetime(),
  completeness: z.enum(["COMPLETE", "PARTIAL"]),
  rack: HardwareRackPlacementSchema.optional(),
  powerFeeds: z.array(HardwarePowerFeedAttachmentSchema).max(8).default([]),
  networkPorts: z
    .array(HardwareNetworkPortAttachmentSchema)
    .max(128)
    .default([]),
  failureDomains: z.array(HardwareFailureDomainSchema).max(32).default([]),
  findings: z.array(z.string().min(1).max(500)).max(100).default([])
});

export const HardwareTopologyAssignmentSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("NOT_ASSIGNED"),
    finding: z.string().min(1).max(500).optional()
  }),
  AssignedHardwareTopologySchema
]);
export type HardwareTopologyAssignment = z.infer<
  typeof HardwareTopologyAssignmentSchema
>;

export const HardwareAssetObservationSchema = z.object({
  assetId: z.string().min(1).max(200),
  providerId: z.string().min(1).max(160),
  providerResourceId: z.string().min(1).max(500),
  serialNumber: z.string().min(1).max(300),
  uuid: z.string().min(1).max(300).optional(),
  manufacturer: z.string().min(1).max(300),
  model: z.string().min(1).max(300),
  biosVersion: z.string().min(1).max(300).optional(),
  powerState: HardwarePowerStateSchema,
  health: HardwareHealthSchema,
  lifecycleStatus: HardwareAssetLifecycleStatusSchema,
  runtimeStatus: ComponentStatusSchema,
  processor: HardwareProcessorSummarySchema,
  memory: HardwareMemorySummarySchema,
  firmware: z.array(HardwareFirmwareObservationSchema).default([]),
  components: z.array(HardwareComponentObservationSchema).default([]),
  componentDiscovery: z
    .object({
      completeness: HardwareDiscoveryCompletenessSchema,
      attemptedCollections: z.array(z.string().min(1).max(100)).default([]),
      unavailableCollections: z.array(z.string().min(1).max(100)).default([])
    })
    .default({
      completeness: "NOT_REPORTED",
      attemptedCollections: [],
      unavailableCollections: []
    }),
  securityPosture: HardwareSecurityPostureSchema,
  firmwarePolicyEvaluation: HardwareFirmwarePolicyEvaluationSchema.optional(),
  observedAt: z.string().datetime(),
  observedStateRevision: z.string().min(1).max(300),
  rawEvidenceHash: z.string().min(1).max(300),
  metadata: z.record(z.string(), z.unknown()).default({})
});
export type HardwareAssetObservation = z.infer<
  typeof HardwareAssetObservationSchema
>;

export const HardwareAssetRecordSchema = HardwareAssetObservationSchema.extend({
  tenantId: z.string().min(1).max(200).optional(),
  poolId: z.string().min(1).max(200).optional(),
  siteId: z.string().min(1).max(200),
  region: z.string().min(1).max(100),
  availabilityZone: z.string().min(1).max(100).optional(),
  rackId: z.string().min(1).max(200).optional(),
  topology: HardwareTopologyAssignmentSchema.default({
    status: "NOT_ASSIGNED"
  }),
  sovereigntyClass: z.string().min(1).max(100),
  desiredStateRevision: z.string().min(1).max(300),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type HardwareAssetRecord = z.infer<typeof HardwareAssetRecordSchema>;
