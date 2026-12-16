/**
 * Tenant Isolation Model
 *
 * Provides first-class tenant/organization/data-domain support for
 * multi-tenant sovereign deployments.
 */

import { z } from "zod/v3";
import { RegionSchema, ClassificationSchema } from "./basic-schemas";

/**
 * Tenant represents an organization using the platform
 * (e.g., BharatGov, DefenseForce, FinanceMinistry, BankHQ)
 */
export const TenantSchema = z.object({
  tenantId: z.string(),
  tenantName: z.string(),
  tenantType: z.enum([
    "GOVERNMENT",
    "DEFENSE",
    "BANKING",
    "CRITICAL_INFRASTRUCTURE",
    "ENTERPRISE",
  ]),
  dataResidency: RegionSchema,
  maxClassification: ClassificationSchema,
  status: z.enum(["ACTIVE", "SUSPENDED", "PROVISIONING", "DECOMMISSIONED"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  metadata: z.record(z.unknown()).optional(),
});

export type Tenant = z.infer<typeof TenantSchema>;

/**
 * Data Domain represents a logical data boundary within a tenant
 * (e.g., HR, Finance, Operations, Intelligence)
 */
export const DataDomainSchema = z.object({
  domainId: z.string(),
  tenantId: z.string(),
  domainName: z.string(),
  domainType: z.enum([
    "OPERATIONS",
    "FINANCE",
    "HR",
    "INTELLIGENCE",
    "LOGISTICS",
    "LEGAL",
    "TECHNOLOGY",
    "GENERAL",
  ]),
  classification: ClassificationSchema,
  ownerUserId: z.string(),
  allowedUsers: z.array(z.string()),
  allowedRoles: z.array(z.string()),
  createdAt: z.string(),
  metadata: z.record(z.unknown()).optional(),
});

export type DataDomain = z.infer<typeof DataDomainSchema>;

/**
 * Workspace represents an access-entitlement scope within a tenant.
 *
 * Unlike DataDomain/Department (structural containment — a resource or user
 * belongs to exactly one), Workspace is a many-to-many entitlement tag: a
 * user may hold several workspace memberships, and a resource declares the
 * single workspace it belongs to. Scoped directly under Tenant (a sibling of
 * Department), not nested under it.
 */
export const WorkspaceSchema = z.object({
  workspaceId: z.string(),
  tenantId: z.string(),
  name: z.string(),
  code: z.string(),
  description: z.string().optional(),
  status: z.enum(["ACTIVE", "SUSPENDED", "ARCHIVED"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  userCount: z.number().int().nonnegative().optional(),
});

export type Workspace = z.infer<typeof WorkspaceSchema>;

/**
 * Workspace creation request
 */
export const WorkspaceCreateRequestSchema = z.object({
  name: z.string().min(1).max(100),
  code: z
    .string()
    .min(1)
    .max(50)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "code must be a lowercase, hyphenated slug"),
  description: z.string().max(500).optional(),
  status: z.enum(["ACTIVE", "SUSPENDED"]).default("ACTIVE"),
});

export type WorkspaceCreateRequest = z.infer<typeof WorkspaceCreateRequestSchema>;

/**
 * Workspace update request (partial)
 */
export const WorkspaceUpdateRequestSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(500).optional(),
  status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
});

export type WorkspaceUpdateRequest = z.infer<typeof WorkspaceUpdateRequestSchema>;

/**
 * Assign/remove a user from a workspace
 */
export const WorkspaceUserAssignmentRequestSchema = z.object({
  userId: z.string().min(1),
});

export type WorkspaceUserAssignmentRequest = z.infer<
  typeof WorkspaceUserAssignmentRequestSchema
>;

/**
 * Isolation Boundary defines hard separation rules
 */
export const IsolationBoundarySchema = z.object({
  boundaryId: z.string(),
  boundaryType: z.enum([
    "TENANT_ISOLATION",
    "DATA_DOMAIN_ISOLATION",
    "CLASSIFICATION_ISOLATION",
    "REGIONAL_ISOLATION",
  ]),
  sourceTenantId: z.string().optional(),
  sourceDataDomain: z.string().optional(),
  isolationRules: z.array(
    z.object({
      ruleId: z.string(),
      ruleType: z.enum([
        "DENY_CROSS_TENANT_ACCESS",
        "DENY_CROSS_DOMAIN_ACCESS",
        "DENY_REGION_EXPORT",
        "DENY_CLASSIFICATION_LEAK",
      ]),
      scope: z.record(z.unknown()),
      enforced: z.boolean(),
    })
  ),
  violationPolicy: z.enum(["BLOCK", "ALERT", "LOG"]),
  createdAt: z.string(),
});

export type IsolationBoundary = z.infer<typeof IsolationBoundarySchema>;

/**
 * Tenant isolation test result
 */
export const IsolationTestResultSchema = z.object({
  testId: z.string(),
  testType: z.enum([
    "CROSS_TENANT_DATA_ACCESS",
    "CROSS_TENANT_API_ACCESS",
    "CROSS_DOMAIN_ACCESS",
    "CLASSIFICATION_LEAK",
    "REGION_LEAK",
  ]),
  sourceTenant: z.string(),
  targetTenant: z.string(),
  expectedOutcome: z.enum(["DENY", "ALLOW"]),
  actualOutcome: z.enum(["DENY", "ALLOW"]),
  passed: z.boolean(),
  evidence: z.string(),
  testedAt: z.string(),
  testedBy: z.string(),
});

export type IsolationTestResult = z.infer<typeof IsolationTestResultSchema>;

/**
 * Tenant isolation proof response
 */
export const TenantIsolationProofSchema = z.object({
  tenantId: z.string(),
  isolationScore: z.number().min(0).max(100), // 0-100 score
  lastTestedAt: z.string(),
  testResults: z.array(IsolationTestResultSchema),
  violations: z.array(
    z.object({
      violationId: z.string(),
      violationType: z.string(),
      severity: z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"]),
      description: z.string(),
      detectedAt: z.string(),
      remediated: z.boolean(),
    })
  ),
  summary: z.object({
    totalTests: z.number(),
    passedTests: z.number(),
    failedTests: z.number(),
    criticalViolations: z.number(),
  }),
});

export type TenantIsolationProof = z.infer<typeof TenantIsolationProofSchema>;

/**
 * Tenant creation request
 */
export const TenantCreateRequestSchema = z.object({
  tenantName: z.string().min(1).max(100),
  tenantType: z.enum([
    "GOVERNMENT",
    "DEFENSE",
    "BANKING",
    "CRITICAL_INFRASTRUCTURE",
    "ENTERPRISE",
  ]),
  dataResidency: RegionSchema,
  maxClassification: ClassificationSchema,
  metadata: z.record(z.unknown()).optional(),
});

export type TenantCreateRequest = z.infer<typeof TenantCreateRequestSchema>;

/**
 * Tenant status update request (lifecycle transitions: suspend, reactivate,
 * decommission, etc.)
 */
export const TenantStatusUpdateRequestSchema = z.object({
  status: z.enum(["ACTIVE", "SUSPENDED", "PROVISIONING", "DECOMMISSIONED"]),
  reason: z.string().min(1).max(500).optional(),
});

export type TenantStatusUpdateRequest = z.infer<
  typeof TenantStatusUpdateRequestSchema
>;

/**
 * Tenant list response
 */
export const TenantListResponseSchema = z.object({
  tenants: z.array(TenantSchema),
  total: z.number(),
});

export type TenantListResponse = z.infer<typeof TenantListResponseSchema>;

/**
 * Data domain creation request
 */
export const DataDomainCreateRequestSchema = z.object({
  tenantId: z.string(),
  domainName: z.string().min(1).max(100),
  domainType: z.enum([
    "OPERATIONS",
    "FINANCE",
    "HR",
    "INTELLIGENCE",
    "LOGISTICS",
    "LEGAL",
    "TECHNOLOGY",
    "GENERAL",
  ]),
  classification: ClassificationSchema,
  ownerUserId: z.string(),
  allowedUsers: z.array(z.string()).optional(),
  allowedRoles: z.array(z.string()).optional(),
  metadata: z.record(z.unknown()).optional(),
});

export type DataDomainCreateRequest = z.infer<
  typeof DataDomainCreateRequestSchema
>;

/**
 * Isolation test request
 */
export const IsolationTestRequestSchema = z.object({
  tenantId: z.string(),
  testTypes: z
    .array(
      z.enum([
        "CROSS_TENANT_DATA_ACCESS",
        "CROSS_TENANT_API_ACCESS",
        "CROSS_DOMAIN_ACCESS",
        "CLASSIFICATION_LEAK",
        "REGION_LEAK",
      ])
    )
    .optional(),
  targetTenantId: z.string().optional(),
});

export type IsolationTestRequest = z.infer<typeof IsolationTestRequestSchema>;
