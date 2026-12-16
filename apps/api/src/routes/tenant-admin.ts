// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

/**
 * Tenant Administration Routes
 *
 * CRUD endpoints for tenant, data domain, and isolation management.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";

import { requireWriteAccess } from "../middleware/require-role.js";

import {
  TenantCreateRequestSchema,
  TenantStatusUpdateRequestSchema,
  DataDomainCreateRequestSchema,
  IsolationTestRequestSchema,
  type Tenant,
  type TenantIsolationProof,
} from "@federis/contracts";
import { TenantIsolationEnforcer } from "../domain/tenant-isolation.js";
import { syncDataDomainsToOpa } from "./admin.js";

/**
 * Register tenant admin routes
 */
export async function registerTenantAdminRoutes(app: FastifyInstance) {
  // Block AUDIT_OFFICER and ANALYST_L2 from all mutating operations in this plugin.
  app.addHook("preHandler", async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      return;
    }
    return requireWriteAccess(app)(request, reply);
  });

  /**
   * List all tenants
   */
  app.get(
    "/api/admin/tenants",
    {
      preValidation: [app.authenticate],
    },
    async (
      request: FastifyRequest,
      reply: FastifyReply
    ) => {
      const user = request.user;
      const { status } = request.query as { status?: string };
      const registry = request.server.platform.adminRegistry;

      // Extract tenant_id from JWT claims (server-validated, NOT user metadata)
      const userTenantId =
        user.tenantId ||
        user.tenant_id ||
        (typeof user.claims?.tenant_id === "string"
          ? user.claims.tenant_id
          : undefined);

      // Platform admins can see all tenants
      if (user.roles.includes("platform-admin")) {
        if ("getAllTenants" in registry) {
          const tenants = await registry.getAllTenants(status);
          return reply.send({ tenants, total: tenants.length });
        }
        return reply.send({ tenants: [], total: 0 });
      }

      // DevOps and other roles: restricted to own tenant only
      if (!userTenantId) {
        return reply.code(403).send({
          error: "User not associated with any tenant",
        });
      }

      // Check minimum required role
      if (
        !user.roles.includes("devops") &&
        !user.roles.includes("tenant-admin") &&
        !user.roles.includes("audit-officer")
      ) {
        return reply.code(403).send({ error: "Insufficient permissions" });
      }

      // Get only user's own tenant
      if ("getTenant" in registry) {
        const tenant = await registry.getTenant(userTenantId);
        if (!tenant) {
          return reply.code(404).send({ error: "Tenant not found" });
        }
        return reply.send({ tenants: [tenant], total: 1 });
      }

      return reply.send({ tenants: [], total: 0 });
    }
  );

  /**
   * Get single tenant
   */
  app.get(
    "/api/admin/tenants/:tenantId",
    {
      preValidation: [app.authenticate],
    },
    async (
      request: FastifyRequest,
      reply: FastifyReply
    ) => {
      const user = request.user;
      const { tenantId } = request.params as { tenantId: string };
      const registry = request.server.platform.adminRegistry;

      // Extract tenant_id from JWT claims (server-validated)
      const userTenantId = user.tenantId || user.claims?.tenant_id;

      // Platform admins can access any tenant
      if (!user.roles.includes("platform-admin")) {
        // Non-platform-admin users can only access their own tenant
        if (!userTenantId || userTenantId !== tenantId) {
          return reply.code(403).send({
            error: "Access denied: can only access own tenant data",
          });
        }
      }

      if ("getTenant" in registry) {
        const tenant = await registry.getTenant(tenantId);
        if (!tenant) {
          return reply.code(404).send({ error: "Tenant not found" });
        }
        return reply.send(tenant);
      }

      return reply.code(404).send({ error: "Tenant not found" });
    }
  );

  /**
   * Create new tenant
   * NOTE: Rate limiting should be applied at the gateway/reverse-proxy level
   * to prevent abuse of tenant creation endpoint.
   */
  app.post(
    "/api/admin/tenants",
    {
      preValidation: [app.authenticate],
    },
    async (
      request: FastifyRequest,
      reply: FastifyReply
    ) => {
      const user = request.user;

      // CRITICAL: Only platform-admin can create tenants
      // No other roles (devops, tenant-admin, etc.) are permitted
      if (!user.roles.includes("platform-admin")) {
        return reply.code(403).send({
          error: "Forbidden: Only platform-admin can create tenants"
        });
      }

      // Validate request body
      const parseResult = TenantCreateRequestSchema.safeParse(request.body);
      if (!parseResult.success) {
        // Sanitize error message to avoid leaking schema details
        return reply.code(400).send({
          error: "Invalid tenant creation request"
        });
      }

      const createRequest = parseResult.data;
      const registry = request.server.platform.adminRegistry;

      if ("createTenant" in registry) {
        const tenant = await registry.createTenant(createRequest);
        return reply.code(201).send(tenant);
      }

      return reply.code(501).send({ error: "Tenant creation not supported" });
    }
  );

  /**
   * Shared core for both the PATCH .../status route and the DELETE
   * (soft-delete/decommission) route below. DECOMMISSIONED is a terminal
   * state: once a tenant is decommissioned it cannot transition to any
   * other status via either route.
   */
  const transitionTenantStatus = async (
    request: FastifyRequest,
    reply: FastifyReply,
    nextStatus: Tenant["status"],
    reason: string | undefined
  ) => {
    const user = request.user;
    const { tenantId } = request.params as { tenantId: string };

    // CRITICAL: Only platform-admin can change tenant lifecycle status
    // (mirrors the restriction on tenant creation above).
    if (!user.roles.includes("platform-admin")) {
      return reply.code(403).send({
        error: "Forbidden: Only platform-admin can change tenant status",
      });
    }

    const registry = request.server.platform.adminRegistry;

    if (!("getTenant" in registry) || !("updateTenantStatus" in registry)) {
      return reply
        .code(501)
        .send({ error: "Tenant status update not supported" });
    }

    const existing = await registry.getTenant(tenantId);
    if (!existing) {
      return reply.code(404).send({ error: "Tenant not found" });
    }

    // DECOMMISSIONED is terminal - no further transitions allowed.
    if (existing.status === "DECOMMISSIONED") {
      return reply.code(409).send({
        error: "Tenant is decommissioned and cannot change status",
      });
    }

    if (existing.status === nextStatus) {
      return reply.code(409).send({
        error: `Tenant is already in status ${nextStatus}`,
      });
    }

    const updated = await registry.updateTenantStatus(
      tenantId,
      nextStatus,
      reason,
      user.sub
    );
    if (!updated) {
      return reply.code(404).send({ error: "Tenant not found" });
    }

    return reply.send(updated);
  };

  /**
   * Update tenant lifecycle status (suspend, reactivate, decommission, etc.)
   */
  app.patch(
    "/api/admin/tenants/:tenantId/status",
    {
      preValidation: [app.authenticate],
    },
    async (
      request: FastifyRequest,
      reply: FastifyReply
    ) => {
      const parseResult = TenantStatusUpdateRequestSchema.safeParse(
        request.body
      );
      if (!parseResult.success) {
        return reply.code(400).send({
          error: "Invalid tenant status update request",
        });
      }

      const { status: nextStatus, reason } = parseResult.data;
      return transitionTenantStatus(request, reply, nextStatus, reason);
    }
  );

  /**
   * Decommission (soft-delete) a tenant. Equivalent to
   * PATCH .../status { status: "DECOMMISSIONED" } — provided as a dedicated
   * verb for REST parity with the Department soft-delete endpoint.
   */
  app.delete(
    "/api/admin/tenants/:tenantId",
    {
      preValidation: [app.authenticate],
    },
    async (
      request: FastifyRequest,
      reply: FastifyReply
    ) => {
      const body = (request.body ?? {}) as { reason?: unknown };
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      return transitionTenantStatus(request, reply, "DECOMMISSIONED", reason);
    }
  );

  /**
   * List data domains for the CALLER'S OWN tenant, resolved server-side
   * from the JWT claim — no tenantId path/query param at all, same shape
   * as GET /api/admin/workspaces. Added alongside the tenant-scoped
   * :tenantId route below (kept as-is for admin cross-tenant browsing,
   * e.g. TenantIsolationPage) specifically so the "create/manage my
   * domains" admin UI never has to guess or supply a tenant identifier —
   * see the createDataDomain route's own comment for why that's risky
   * (the admin console's `activeTenant` is a cosmetic display value, not
   * a real tenant_id).
   */
  app.get(
    "/api/admin/data-domains",
    {
      preValidation: [app.authenticate],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      const claimedTenantId = user.claims?.tenant_id;
      const tenantId = user.tenantId ?? (typeof claimedTenantId === "string" ? claimedTenantId : undefined);
      if (!tenantId) {
        return reply.code(403).send({ error: "A verified tenant claim is required." });
      }
      const registry = request.server.platform.adminRegistry;
      if ("getDataDomains" in registry) {
        const domains = await registry.getDataDomains(tenantId);
        return reply.send({ domains, total: domains.length });
      }
      return reply.send({ domains: [], total: 0 });
    }
  );

  /**
   * List data domains for a tenant
   */
  app.get(
    "/api/admin/tenants/:tenantId/data-domains",
    {
      preValidation: [app.authenticate],
    },
    async (
      request: FastifyRequest,
      reply: FastifyReply
    ) => {
      const user = request.user;
      const { tenantId } = request.params as { tenantId: string };

      // Extract tenant_id from JWT claims (server-validated, NOT user metadata)
      const userTenantId = user.tenantId || user.claims?.tenant_id;

      // Platform admins can access any tenant's domains
      if (!user.roles.includes("platform-admin")) {
        // Non-platform-admin users can only access their own tenant's domains
        if (!userTenantId || userTenantId !== tenantId) {
          return reply.code(403).send({
            error: "Access denied: can only access own tenant data",
          });
        }
      }

      const registry = request.server.platform.adminRegistry;

      if ("getDataDomains" in registry) {
        const domains = await registry.getDataDomains(tenantId);
        return reply.send({ domains, total: domains.length });
      }

      return reply.send({ domains: [], total: 0 });
    }
  );

  /**
   * Create data domain
   */
  app.post(
    "/api/admin/data-domains",
    {
      preValidation: [app.authenticate],
    },
    async (
      request: FastifyRequest,
      reply: FastifyReply
    ) => {
      const user = request.user;

      // Check permissions
      if (
        !user.roles.includes("platform-admin") &&
        !user.roles.includes("devops")
      ) {
        return reply.code(403).send({ error: "Insufficient permissions" });
      }

      // Validate request body
      const parseResult = DataDomainCreateRequestSchema.safeParse(
        request.body
      );
      if (!parseResult.success) {
        return reply.status(400).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-4040",
    message: "One or more fields contain invalid values. Please check your input and try again.",
    suggestedAction: "Review and correct the highlighted fields",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
      }

      // Server-resolved tenant, from the same JWT-claim source the sibling
      // GET route above already trusts — never the client-submitted
      // tenantId. federis_data_domains.tenant_id has a real FK constraint
      // to federis_tenants (migration 0005); the admin console's
      // `activeTenant` is a cosmetic display value (e.g. "BharatGov" — a
      // display name shared by many distinct real tenant rows, not itself
      // a valid tenant_id), so trusting it here produced a foreign-key
      // violation on every create. This also closes a minor tenant-
      // isolation gap: a caller could previously create a domain under an
      // arbitrary tenantId of their choosing.
      const claimedTenantId = user.claims?.tenant_id;
      const resolvedTenantId =
        user.tenantId ?? (typeof claimedTenantId === "string" ? claimedTenantId : undefined);
      if (!resolvedTenantId) {
        return reply.code(403).send({ error: "A verified tenant claim is required to create a data domain." });
      }
      const createRequest = { ...parseResult.data, tenantId: resolvedTenantId };
      const registry = request.server.platform.adminRegistry;

      if ("createDataDomain" in registry) {
        const domain = await registry.createDataDomain(createRequest);
        await syncDataDomainsToOpa(request.server, domain.tenantId);
        return reply.code(201).send(domain);
      }

      return reply
        .code(501)
        .send({ error: "Data domain creation not supported" });
    }
  );

  /**
   * Run isolation tests for a tenant
   *
   * CONCURRENCY: Production deployments should add a rate limiter and
   * concurrency control (e.g., max 2 concurrent tests per tenant) to
   * prevent resource exhaustion from parallel test execution.
   */
  app.post(
    "/api/admin/tenants/:tenantId/isolation-tests",
    {
      preValidation: [app.authenticate],
    },
    async (
      request: FastifyRequest,
      reply: FastifyReply
    ) => {
      const user = request.user;
      const { tenantId } = request.params as { tenantId: string };

      // Extract tenant_id from JWT claims (server-validated, NOT user metadata)
      const userTenantId = user.tenantId || user.claims?.tenant_id;

      // Only platform-admin and devops can run tests
      if (
        !user.roles.includes("platform-admin") &&
        !user.roles.includes("devops")
      ) {
        return reply.code(403).send({ error: "Insufficient permissions" });
      }

      // Check user's tenant matches tenantId unless platform-admin
      if (!user.roles.includes("platform-admin")) {
        if (!userTenantId || userTenantId !== tenantId) {
          return reply.code(403).send({
            error: "Access denied: can only run tests for own tenant",
          });
        }
      }

      // Validate request body
      const parseResult = IsolationTestRequestSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.status(400).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-4040",
    message: "One or more fields contain invalid values. Please check your input and try again.",
    suggestedAction: "Review and correct the highlighted fields",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
      }

      const testRequest = parseResult.data;
      const testTypes = testRequest.testTypes || [
        "CROSS_TENANT_DATA_ACCESS",
        "CROSS_TENANT_API_ACCESS",
        "CROSS_DOMAIN_ACCESS",
        "CLASSIFICATION_LEAK",
        "REGION_LEAK",
      ];

      const registry = request.server.platform.adminRegistry;

      // Prefer a real, distinct tenant as the cross-tenant test target so the
      // CROSS_TENANT_DATA_ACCESS test proves denial against actual tenant
      // data rather than a synthetic placeholder ID. Fall back to a clearly
      // marked synthetic ID only when no other tenant exists in the system.
      let targetTenantId = testRequest.targetTenantId;
      if (!targetTenantId) {
        if ("getAllTenants" in registry) {
          const otherTenants = (await registry.getAllTenants()).filter(
            (t) => t.tenantId !== tenantId
          );
          targetTenantId = otherTenants[0]?.tenantId;
        }
        targetTenantId ??= "synthetic-test-tenant-no-other-tenant-exists";
      }

      // Run isolation tests
      const results = await TenantIsolationEnforcer.runIsolationTests(
        tenantId,
        targetTenantId,
        testTypes
      );

      // Store results in database
      if ("recordIsolationTestResults" in registry) {
        await registry.recordIsolationTestResults(results);
      }

      return reply.send({
        testId: `test-batch-${Date.now()}`,
        tenantId,
        results,
        summary: {
          total: results.length,
          passed: results.filter((r) => r.passed).length,
          failed: results.filter((r) => !r.passed).length,
        },
      });
    }
  );

  /**
   * Get isolation proof for a tenant
   */
  app.get(
    "/api/admin/tenants/:tenantId/isolation-proof",
    {
      preValidation: [app.authenticate],
    },
    async (
      request: FastifyRequest,
      reply: FastifyReply
    ) => {
      const user = request.user;
      const { tenantId } = request.params as { tenantId: string };

      // Check permissions
      if (
        !user.roles.includes("platform-admin") &&
        !user.roles.includes("devops") &&
        user.metadata?.tenantId !== tenantId
      ) {
        return reply.code(403).send({ error: "Insufficient permissions" });
      }

      const registry = request.server.platform.adminRegistry;

      if ("getIsolationProof" in registry) {
        const proof = await registry.getIsolationProof(tenantId);
        return reply.send(proof);
      }

      // Fallback: empty proof
      const emptyProof: TenantIsolationProof = {
        tenantId,
        isolationScore: 0,
        lastTestedAt: new Date().toISOString(),
        testResults: [],
        violations: [],
        summary: {
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          criticalViolations: 0,
        },
      };

      return reply.send(emptyProof);
    }
  );
}
