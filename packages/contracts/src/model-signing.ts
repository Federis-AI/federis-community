import { z } from 'zod/v3';

/**
 * Model Artifact Signing Contracts
 *
 * Provides cryptographic signing, verification, and approval workflows
 * for ML model artifacts with SBOM and provenance tracking.
 */

// ============================================================================
// Enums
// ============================================================================

export enum SignatureAlgorithm {
  COSIGN = 'COSIGN',
  GPG = 'GPG',
  SSH = 'SSH',
}

export enum SBOMFormat {
  CYCLONEDX = 'CYCLONEDX',
  SPDX = 'SPDX',
}

export enum ModelApprovalStatus {
  CANDIDATE = 'CANDIDATE',
  SECURITY_REVIEW = 'SECURITY_REVIEW',
  POLICY_REVIEW = 'POLICY_REVIEW',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

// ============================================================================
// Zod Schemas
// ============================================================================

export const SignatureAlgorithmSchema = z.nativeEnum(SignatureAlgorithm);

export const SBOMFormatSchema = z.nativeEnum(SBOMFormat);

export const ModelApprovalStatusSchema = z.nativeEnum(ModelApprovalStatus);

export const ModelArtifactSignatureSchema = z.object({
  signatureDigest: z.string().min(1, 'Signature digest is required'),
  signerIdentity: z.string().min(1, 'Signer identity is required'),
  signedAt: z.string().datetime(),
  algorithm: SignatureAlgorithmSchema,
  publicKeyRef: z.string().optional(),
  certificateChain: z.array(z.string()).optional(),
  timestampAuthority: z.string().optional(),
});

export const SBOMComponentSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  type: z.enum(['library', 'framework', 'dataset', 'model', 'application', 'container', 'file']),
  supplier: z.string().optional(),
  licenses: z.array(z.string()).optional(),
  hashes: z.record(z.string(), z.string()).optional(),
  purl: z.string().optional(),
  cpe: z.string().optional(),
  vulnerabilities: z.array(z.object({
    id: z.string(),
    severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'NONE']),
    description: z.string().optional(),
  })).optional(),
});

export const SBOMDependencySchema = z.object({
  ref: z.string(),
  dependsOn: z.array(z.string()),
});

export const ModelSBOMSchema = z.object({
  sbomRef: z.string().min(1, 'SBOM reference is required'),
  sbomFormat: SBOMFormatSchema,
  version: z.string().default('1.0'),
  components: z.array(SBOMComponentSchema),
  dependencies: z.array(SBOMDependencySchema),
  generatedAt: z.string().datetime(),
  serialNumber: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const ModelProvenanceSchema = z.object({
  sourceRepo: z.string().url('Source repository must be a valid URL'),
  commitSha: z.string().regex(/^[a-f0-9]{40}$/, 'Commit SHA must be a valid 40-character hex string'),
  buildTimestamp: z.string().datetime(),
  builder: z.string().min(1, 'Builder identity is required'),
  buildPlatform: z.string().optional(),
  buildConfig: z.record(z.string(), z.unknown()).optional(),
  trainingDataRefs: z.array(z.string()).optional(),
  parentModelRefs: z.array(z.string()).optional(),
  reproducible: z.boolean().default(false),
});

export const ModelArtifactMetadataSchema = z.object({
  modelId: z.string().min(1, 'Model ID is required'),
  modelName: z.string().min(1, 'Model name is required'),
  modelVersion: z.string().min(1, 'Model version is required'),
  artifactUri: z.string().url('Artifact URI must be valid'),
  artifactHash: z.string().min(1, 'Artifact hash is required'),
  signature: ModelArtifactSignatureSchema,
  sbom: ModelSBOMSchema,
  provenance: ModelProvenanceSchema,
  attestations: z.array(z.object({
    type: z.string(),
    predicate: z.record(z.string(), z.unknown()),
    timestamp: z.string().datetime(),
  })).optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const ModelVerificationResultSchema = z.object({
  verified: z.boolean(),
  signatureValid: z.boolean(),
  sbomPresent: z.boolean(),
  provenanceValid: z.boolean().default(true),
  issues: z.array(z.object({
    severity: z.enum(['ERROR', 'WARNING', 'INFO']),
    code: z.string(),
    message: z.string(),
    field: z.string().optional(),
  })),
  verifiedAt: z.string().datetime(),
  verifiedBy: z.string().optional(),
  certificateChainValid: z.boolean().optional(),
  vulnerabilityCount: z.object({
    critical: z.number().default(0),
    high: z.number().default(0),
    medium: z.number().default(0),
    low: z.number().default(0),
  }).optional(),
});

export const ModelApprovalRequestSchema = z.object({
  requestId: z.string().uuid().optional(),
  modelId: z.string().min(1, 'Model ID is required'),
  modelVersion: z.string().min(1, 'Model version is required'),
  requestedBy: z.string().min(1, 'Requester identity is required'),
  requestedAt: z.string().datetime(),
  approverNotes: z.string().optional(),
  securityReviewPassed: z.boolean(),
  policyComplianceChecked: z.boolean().default(false),
  performanceMetrics: z.record(z.string(), z.number()).optional(),
  deploymentTarget: z.string().optional(),
  urgency: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).default('MEDIUM'),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const ModelApprovalResponseSchema = z.object({
  approvalId: z.string().uuid(),
  requestId: z.string().uuid(),
  modelId: z.string(),
  modelVersion: z.string(),
  status: ModelApprovalStatusSchema,
  approvedBy: z.string().optional(),
  approvedAt: z.string().datetime().optional(),
  rejectedBy: z.string().optional(),
  rejectedAt: z.string().datetime().optional(),
  rejectionReason: z.string().optional(),
  requiresSecondApproval: z.boolean(),
  approvalCount: z.number().min(0),
  requiredApprovalCount: z.number().min(1).default(1),
  approvers: z.array(z.object({
    identity: z.string(),
    approvedAt: z.string().datetime(),
    notes: z.string().optional(),
  })).optional(),
  conditions: z.array(z.string()).optional(),
  expiresAt: z.string().datetime().optional(),
});

export const ModelSigningPolicySchema = z.object({
  policyId: z.string().min(1),
  policyName: z.string().min(1),
  requiredApprovals: z.number().min(1).default(1),
  requireMakerChecker: z.boolean().default(false),
  allowedSignatureAlgorithms: z.array(SignatureAlgorithmSchema),
  requiredSBOMFormat: SBOMFormatSchema.optional(),
  maxVulnerabilities: z.object({
    critical: z.number().default(0),
    high: z.number().default(0),
    medium: z.number().optional(),
    low: z.number().optional(),
  }).optional(),
  requireProvenance: z.boolean().default(true),
  allowedBuilders: z.array(z.string()).optional(),
  approvalTimeoutHours: z.number().positive().optional(),
  autoApproveOnConditions: z.array(z.string()).optional(),
});

// ============================================================================
// TypeScript Types
// ============================================================================

export type SignatureAlgorithmType = z.infer<typeof SignatureAlgorithmSchema>;
export type SBOMFormatType = z.infer<typeof SBOMFormatSchema>;
export type ModelApprovalStatusType = z.infer<typeof ModelApprovalStatusSchema>;
export type ModelArtifactSignature = z.infer<typeof ModelArtifactSignatureSchema>;
export type SBOMComponent = z.infer<typeof SBOMComponentSchema>;
export type SBOMDependency = z.infer<typeof SBOMDependencySchema>;
export type ModelSBOM = z.infer<typeof ModelSBOMSchema>;
export type ModelProvenance = z.infer<typeof ModelProvenanceSchema>;
export type ModelArtifactMetadata = z.infer<typeof ModelArtifactMetadataSchema>;
export type ModelVerificationResult = z.infer<typeof ModelVerificationResultSchema>;
export type ModelApprovalRequest = z.infer<typeof ModelApprovalRequestSchema>;
export type ModelApprovalResponse = z.infer<typeof ModelApprovalResponseSchema>;
export type ModelSigningPolicy = z.infer<typeof ModelSigningPolicySchema>;

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Validates a model artifact signature
 */
export function isSignatureValid(signature: ModelArtifactSignature): boolean {
  if (!signature.signatureDigest || signature.signatureDigest.length === 0) {
    return false;
  }

  if (!signature.signerIdentity || signature.signerIdentity.length === 0) {
    return false;
  }

  // Check if signature is not too old (e.g., older than 2 years)
  const signedDate = new Date(signature.signedAt);
  const twoYearsAgo = new Date();
  twoYearsAgo.setFullYear(twoYearsAgo.getFullYear() - 2);

  if (signedDate < twoYearsAgo) {
    return false;
  }

  // Validate algorithm is supported
  const supportedAlgorithms = Object.values(SignatureAlgorithm);
  if (!supportedAlgorithms.includes(signature.algorithm)) {
    return false;
  }

  return true;
}

/**
 * Determines if a model requires maker-checker approval (dual approval)
 */
export function requiresMakerChecker(
  model: ModelArtifactMetadata,
  policy?: ModelSigningPolicy
): boolean {
  // Check policy first if provided
  if (policy?.requireMakerChecker) {
    return true;
  }

  // Production models require maker-checker
  const isProd = model.tags?.some(tag =>
    tag.toLowerCase().includes('prod') ||
    tag.toLowerCase().includes('production')
  );

  if (isProd) {
    return true;
  }

  // High-risk models (with critical vulnerabilities) require maker-checker
  const hasCriticalVulns = model.sbom.components.some(component =>
    component.vulnerabilities?.some(vuln => vuln.severity === 'CRITICAL')
  );

  if (hasCriticalVulns) {
    return true;
  }

  // Models with specific tags require maker-checker
  const highRiskTags = ['sensitive', 'regulatory', 'compliance', 'financial', 'healthcare'];
  const hasHighRiskTag = model.tags?.some(tag =>
    highRiskTags.some(riskTag => tag.toLowerCase().includes(riskTag))
  );

  if (hasHighRiskTag) {
    return true;
  }

  return false;
}

/**
 * Gets the current approval status for a model
 */
export function getApprovalStatus(
  model: ModelArtifactMetadata,
  approvalResponse?: ModelApprovalResponse
): ModelApprovalStatus {
  // If we have an approval response, return its status
  if (approvalResponse) {
    return approvalResponse.status;
  }

  // Check if model has valid signature and SBOM
  const hasValidSignature = isSignatureValid(model.signature);
  const hasSBOM = model.sbom.components.length > 0;

  if (!hasValidSignature || !hasSBOM) {
    return ModelApprovalStatus.CANDIDATE;
  }

  // Check for critical vulnerabilities
  const hasCriticalVulns = model.sbom.components.some(component =>
    component.vulnerabilities?.some(vuln =>
      vuln.severity === 'CRITICAL' || vuln.severity === 'HIGH'
    )
  );

  if (hasCriticalVulns) {
    return ModelApprovalStatus.SECURITY_REVIEW;
  }

  // Check if requires maker-checker
  if (requiresMakerChecker(model)) {
    return ModelApprovalStatus.POLICY_REVIEW;
  }

  // Default to candidate status for new models
  return ModelApprovalStatus.CANDIDATE;
}

/**
 * Validates a verification result meets minimum requirements
 */
export function meetsVerificationRequirements(
  result: ModelVerificationResult,
  policy?: ModelSigningPolicy
): boolean {
  if (!result.verified || !result.signatureValid) {
    return false;
  }

  if (!result.sbomPresent && policy?.requiredSBOMFormat) {
    return false;
  }

  if (!result.provenanceValid && policy?.requireProvenance) {
    return false;
  }

  // Check vulnerability thresholds if policy exists
  if (policy?.maxVulnerabilities && result.vulnerabilityCount) {
    if (result.vulnerabilityCount.critical > policy.maxVulnerabilities.critical) {
      return false;
    }
    if (result.vulnerabilityCount.high > policy.maxVulnerabilities.high) {
      return false;
    }
    if (policy.maxVulnerabilities.medium !== undefined &&
        result.vulnerabilityCount.medium > policy.maxVulnerabilities.medium) {
      return false;
    }
  }

  // Check for blocking errors
  const hasBlockingErrors = result.issues.some(issue => issue.severity === 'ERROR');
  if (hasBlockingErrors) {
    return false;
  }

  return true;
}

/**
 * Calculates total vulnerability score for risk assessment
 */
export function calculateVulnerabilityScore(sbom: ModelSBOM): number {
  let score = 0;

  for (const component of sbom.components) {
    if (!component.vulnerabilities) continue;

    for (const vuln of component.vulnerabilities) {
      switch (vuln.severity) {
        case 'CRITICAL':
          score += 10;
          break;
        case 'HIGH':
          score += 5;
          break;
        case 'MEDIUM':
          score += 2;
          break;
        case 'LOW':
          score += 1;
          break;
        default:
          break;
      }
    }
  }

  return score;
}
