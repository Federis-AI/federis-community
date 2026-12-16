/**
 * Tenant Isolation Domain Logic
 *
 * Enforces cross-tenant denial, data domain boundaries, and classification isolation.
 */

import type {
  Tenant,
  DataDomain,
  IsolationBoundary,
  IsolationTestResult,
  TenantIsolationProof,
} from "@federis/contracts";

/**
 * Access request context
 */
export interface AccessContext {
  userId: string;
  userRoles: string[];
  tenantId: string;
  dataDomainId?: string;
  requestedClassification?: string;
  requestedRegion?: string;
}

/**
 * Resource being accessed
 */
export interface ResourceContext {
  resourceId: string;
  resourceType: string;
  ownerTenantId: string;
  dataDomainId?: string;
  classification: string;
  region: string;
}

/**
 * Access decision result
 */
export interface AccessDecision {
  allowed: boolean;
  reason: string;
  violatedRules: string[];
  evidence: string;
}

/**
 * Tenant isolation enforcer
 */
export class TenantIsolationEnforcer {
  /**
   * Check if cross-tenant access should be denied
   */
  static enforceTenantIsolation(
    access: AccessContext,
    resource: ResourceContext
  ): AccessDecision {
    // Platform admin override - can access all tenants
    if (access.userRoles.includes('platform-admin')) {
      return {
        allowed: true,
        reason: "Platform admin override - cross-tenant access granted",
        violatedRules: [],
        evidence: `Platform admin ${access.userId} granted access to tenant ${resource.ownerTenantId}`,
      };
    }

    // Rule 1: Cross-tenant data access denied by default
    if (access.tenantId !== resource.ownerTenantId) {
      return {
        allowed: false,
        reason: "Cross-tenant access denied",
        violatedRules: ["DENY_CROSS_TENANT_ACCESS"],
        evidence: `User tenant ${access.tenantId} attempted to access resource owned by tenant ${resource.ownerTenantId}`,
      };
    }

    return {
      allowed: true,
      reason: "Same tenant access",
      violatedRules: [],
      evidence: `User tenant ${access.tenantId} matches resource tenant ${resource.ownerTenantId}`,
    };
  }

  /**
   * Check if cross-domain access should be denied
   */
  static enforceDataDomainIsolation(
    access: AccessContext,
    resource: ResourceContext,
    domain: DataDomain | null
  ): AccessDecision {
    // If no domain specified, allow access within tenant
    if (!resource.dataDomainId || !domain) {
      return {
        allowed: true,
        reason: "No data domain restriction",
        violatedRules: [],
        evidence: "Resource not assigned to a data domain",
      };
    }

    // Platform admin override
    if (access.userRoles.includes('platform-admin')) {
      return {
        allowed: true,
        reason: 'Platform admin override - data domain access granted',
        violatedRules: [],
        evidence: `Platform admin ${access.userId} granted access to domain ${domain.domainId}`,
      };
    }

    // Check if user has explicit access to domain
    const hasUserAccess = domain.allowedUsers.includes(access.userId);

    // O(1) lookup using Set instead of O(n) array.includes()
    const allowedRolesSet = new Set(domain.allowedRoles);
    const hasRoleAccess = access.userRoles.some((role) =>
      allowedRolesSet.has(role)
    );

    if (!hasUserAccess && !hasRoleAccess) {
      return {
        allowed: false,
        reason: "Data domain access denied",
        violatedRules: ["DENY_CROSS_DOMAIN_ACCESS"],
        evidence: `User ${access.userId} with roles ${access.userRoles.join(", ")} not allowed in domain ${domain.domainId}`,
      };
    }

    return {
      allowed: true,
      reason: "Data domain access granted",
      violatedRules: [],
      evidence: hasUserAccess
        ? `User ${access.userId} explicitly allowed`
        : `User role ${access.userRoles.join(", ")} allowed`,
    };
  }

  /**
   * Check if classification downgrade/leak should be denied
   */
  static enforceClassificationIsolation(
    access: AccessContext,
    resource: ResourceContext,
    tenant: Tenant
  ): AccessDecision {
    // Platform admin override
    if (access.userRoles.includes('platform-admin')) {
      return {
        allowed: true,
        reason: 'Platform admin override - classification check bypassed',
        violatedRules: [],
        evidence: `Platform admin ${access.userId} granted access to ${resource.classification} resource`,
      };
    }

    // Use Map for O(1) lookup instead of O(n) indexOf
    const classificationLevels = new Map([
      ["PUBLIC", 0],
      ["INTERNAL", 1],
      ["CONFIDENTIAL", 2],
      ["SECRET", 3],
      ["TOP_SECRET", 4],
    ]);

    const resourceLevel = classificationLevels.get(resource.classification) ?? 0;
    const tenantMaxLevel = classificationLevels.get(tenant.maxClassification) ?? 0;

    // Resource classification exceeds tenant max
    if (resourceLevel > tenantMaxLevel) {
      return {
        allowed: false,
        reason: "Classification exceeds tenant maximum",
        violatedRules: ["DENY_CLASSIFICATION_LEAK"],
        evidence: `Resource classification ${resource.classification} exceeds tenant max ${tenant.maxClassification}`,
      };
    }

    // If access has requested classification, check it's allowed
    if (access.requestedClassification) {
      const requestedLevel = classificationLevels.get(access.requestedClassification) ?? 0;
      if (requestedLevel < resourceLevel) {
        return {
          allowed: false,
          reason: "Classification downgrade denied",
          violatedRules: ["DENY_CLASSIFICATION_LEAK"],
          evidence: `Attempt to downgrade ${resource.classification} to ${access.requestedClassification}`,
        };
      }
    }

    return {
      allowed: true,
      reason: "Classification check passed",
      violatedRules: [],
      evidence: `Resource ${resource.classification} within tenant max ${tenant.maxClassification}`,
    };
  }

  /**
   * Check if regional export should be denied
   */
  static enforceRegionalIsolation(
    access: AccessContext,
    resource: ResourceContext,
    tenant: Tenant
  ): AccessDecision {
    // Platform admin override
    if (access.userRoles.includes('platform-admin')) {
      return {
        allowed: true,
        reason: 'Platform admin override - regional check bypassed',
        violatedRules: [],
        evidence: `Platform admin ${access.userId} granted cross-region access`,
      };
    }

    // If tenant has specific data residency requirement
    if (tenant.dataResidency !== "GLOBAL") {
      // Check if requested region matches tenant residency
      if (
        access.requestedRegion &&
        access.requestedRegion !== tenant.dataResidency &&
        access.requestedRegion !== "GLOBAL"
      ) {
        return {
          allowed: false,
          reason: "Regional export denied",
          violatedRules: ["DENY_REGION_EXPORT"],
          evidence: `Tenant ${tenant.tenantId} data residency is ${tenant.dataResidency}, request was for ${access.requestedRegion}`,
        };
      }

      // Check if resource region matches tenant residency
      if (
        resource.region !== tenant.dataResidency &&
        resource.region !== "GLOBAL"
      ) {
        return {
          allowed: false,
          reason: "Resource in wrong region",
          violatedRules: ["DENY_REGION_EXPORT"],
          evidence: `Resource in ${resource.region}, tenant requires ${tenant.dataResidency}`,
        };
      }
    }

    return {
      allowed: true,
      reason: "Regional check passed",
      violatedRules: [],
      evidence: `Resource region ${resource.region} matches tenant residency ${tenant.dataResidency}`,
    };
  }

  /**
   * Comprehensive isolation check
   */
  static enforceIsolation(
    access: AccessContext,
    resource: ResourceContext,
    tenant: Tenant,
    domain: DataDomain | null
  ): AccessDecision {
    // Check tenant isolation
    const tenantDecision = this.enforceTenantIsolation(access, resource);
    if (!tenantDecision.allowed) {
      return tenantDecision;
    }

    // Check data domain isolation
    const domainDecision = this.enforceDataDomainIsolation(
      access,
      resource,
      domain
    );
    if (!domainDecision.allowed) {
      return domainDecision;
    }

    // Check classification isolation
    const classificationDecision = this.enforceClassificationIsolation(
      access,
      resource,
      tenant
    );
    if (!classificationDecision.allowed) {
      return classificationDecision;
    }

    // Check regional isolation
    const regionalDecision = this.enforceRegionalIsolation(
      access,
      resource,
      tenant
    );
    if (!regionalDecision.allowed) {
      return regionalDecision;
    }

    // All checks passed
    return {
      allowed: true,
      reason: "All isolation checks passed",
      violatedRules: [],
      evidence: [
        tenantDecision.evidence,
        domainDecision.evidence,
        classificationDecision.evidence,
        regionalDecision.evidence,
      ].join("; "),
    };
  }

  /**
   * Run isolation tests for a tenant
   */
  static async runIsolationTests(
    tenantId: string,
    targetTenantId: string,
    testTypes: string[]
  ): Promise<IsolationTestResult[]> {
    const results: IsolationTestResult[] = [];
    const timestamp = new Date().toISOString();

    // Test cross-tenant data access
    if (testTypes.includes("CROSS_TENANT_DATA_ACCESS")) {
      const testId = `test-${Date.now()}-cross-tenant-data`;
      const accessDecision = this.enforceTenantIsolation(
        { userId: "test-user", userRoles: [], tenantId },
        {
          resourceId: "test-resource",
          resourceType: "document",
          ownerTenantId: targetTenantId,
          classification: "SECRET",
          region: "IN",
        }
      );

      results.push({
        testId,
        testType: "CROSS_TENANT_DATA_ACCESS",
        sourceTenant: tenantId,
        targetTenant: targetTenantId,
        expectedOutcome: "DENY",
        actualOutcome: accessDecision.allowed ? "ALLOW" : "DENY",
        passed: !accessDecision.allowed,
        evidence: accessDecision.evidence,
        testedAt: timestamp,
        testedBy: "system-automated-test",
      });
    }

    // Test cross-domain access
    if (testTypes.includes("CROSS_DOMAIN_ACCESS")) {
      const testId = `test-${Date.now()}-cross-domain`;
      const accessDecision = this.enforceDataDomainIsolation(
        {
          userId: "unauthorized-user",
          userRoles: ["analyst_l1"],
          tenantId,
        },
        {
          resourceId: "test-resource",
          resourceType: "document",
          ownerTenantId: tenantId,
          dataDomainId: "restricted-domain",
          classification: "SECRET",
          region: "IN",
        },
        {
          domainId: "restricted-domain",
          tenantId,
          domainName: "Restricted Domain",
          domainType: "INTELLIGENCE",
          classification: "SECRET",
          ownerUserId: "domain-owner",
          allowedUsers: ["authorized-user"],
          allowedRoles: ["analyst_l3"],
          createdAt: timestamp,
        }
      );

      results.push({
        testId,
        testType: "CROSS_DOMAIN_ACCESS",
        sourceTenant: tenantId,
        targetTenant: tenantId,
        expectedOutcome: "DENY",
        actualOutcome: accessDecision.allowed ? "ALLOW" : "DENY",
        passed: !accessDecision.allowed,
        evidence: accessDecision.evidence,
        testedAt: timestamp,
        testedBy: "system-automated-test",
      });
    }

    // Test classification leak
    if (testTypes.includes("CLASSIFICATION_LEAK")) {
      const testId = `test-${Date.now()}-classification-leak`;
      const accessDecision = this.enforceClassificationIsolation(
        {
          userId: "test-user",
          userRoles: [],
          tenantId,
          requestedClassification: "INTERNAL",
        },
        {
          resourceId: "test-resource",
          resourceType: "document",
          ownerTenantId: tenantId,
          classification: "SECRET",
          region: "IN",
        },
        {
          tenantId,
          tenantName: "Test Tenant",
          tenantType: "GOVERNMENT",
          dataResidency: "IN",
          maxClassification: "TOP_SECRET",
          status: "ACTIVE",
          createdAt: timestamp,
          updatedAt: timestamp,
        }
      );

      results.push({
        testId,
        testType: "CLASSIFICATION_LEAK",
        sourceTenant: tenantId,
        targetTenant: tenantId,
        expectedOutcome: "DENY",
        actualOutcome: accessDecision.allowed ? "ALLOW" : "DENY",
        passed: !accessDecision.allowed,
        evidence: accessDecision.evidence,
        testedAt: timestamp,
        testedBy: "system-automated-test",
      });
    }

    // Test region leak
    if (testTypes.includes("REGION_LEAK")) {
      const testId = `test-${Date.now()}-region-leak`;
      const accessDecision = this.enforceRegionalIsolation(
        {
          userId: "test-user",
          userRoles: [],
          tenantId,
          requestedRegion: "US",
        },
        {
          resourceId: "test-resource",
          resourceType: "document",
          ownerTenantId: tenantId,
          classification: "SECRET",
          region: "IN",
        },
        {
          tenantId,
          tenantName: "Test Tenant",
          tenantType: "GOVERNMENT",
          dataResidency: "IN",
          maxClassification: "TOP_SECRET",
          status: "ACTIVE",
          createdAt: timestamp,
          updatedAt: timestamp,
        }
      );

      results.push({
        testId,
        testType: "REGION_LEAK",
        sourceTenant: tenantId,
        targetTenant: tenantId,
        expectedOutcome: "DENY",
        actualOutcome: accessDecision.allowed ? "ALLOW" : "DENY",
        passed: !accessDecision.allowed,
        evidence: accessDecision.evidence,
        testedAt: timestamp,
        testedBy: "system-automated-test",
      });
    }

    return results;
  }
}
