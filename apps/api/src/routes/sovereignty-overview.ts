import { RegionSchema } from "@federis/contracts";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod/v3";

import { routingSeries, sovereigntyDecisions, summarizeRegions } from "../domain/sovereignty-overview.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";
import { countTenantsByRegion } from "../infrastructure/tenant-regions.js";
import { PostgresSovereigntyPolicyReader } from "../infrastructure/sovereignty-policy-reader.js";
import { isPlatformAdminPrincipal, resolveActor, visibleToCaller } from "./audit.js";
import { requireRoles, type RequiredRole } from "./access-control.js";

// What the sovereignty controls enforce, and what the audit trail says they
// decided. Every figure here is read from the platform (the sovereign policy
// configuration, the published Data Sovereignty policies, the user directory,
// the tenants and the audit trail); nothing is a stored claim.

const READ_ROLES: RequiredRole[] = ["PLATFORM_ADMIN", "COMPLIANCE", "AUDITOR", "DEVOPS"];
const WindowQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });
const RoutingQuery = z.object({ minutes: z.coerce.number().int().min(5).max(1440).default(60) });
const ROUTING_BUCKETS = 12;
const ViolationsQuery = WindowQuery.extend({ limit: z.coerce.number().int().min(1).max(100).default(10), offset: z.coerce.number().int().min(0).default(0) });

const invalid = (request: { id: string }) => ({
  productName: "Federis AI",
  errorCode: "FEDERIS-4040",
  message: "One or more fields contain invalid values. Please check your input and try again.",
  suggestedAction: "Review and correct the highlighted fields",
  requestId: request.id,
  timestamp: new Date().toISOString()
});

export const sovereigntyOverviewRoutes: FastifyPluginAsync = async (app) => {
  const gate = { preValidation: [app.authenticate], preHandler: requireRoles(READ_ROLES, "sovereignty-enforcement") };

  /** The caller's tenant's decisions in the window. */
  const decisionsFor = (request: { authPrincipal?: { tenantId?: string; roles?: string[] } | undefined }, days: number) => {
    const tenantId = request.authPrincipal?.tenantId ?? installationTenant(app.config);
    const isPlatformAdmin = isPlatformAdminPrincipal(request.authPrincipal?.roles);
    const since = Date.now() - days * 86_400_000;
    const events = app.platform.auditVault
      .listAll()
      .filter((event) => visibleToCaller(event, tenantId, isPlatformAdmin))
      .filter((event) => Date.parse(event.occurredAt) >= since);
    return { tenantId, isPlatformAdmin, decisions: sovereigntyDecisions(events) };
  };

  // Live view: requests per region over the last hour (or the window asked for), from the audit trail.
  app.get("/api/admin/sovereignty-enforcement/routing", gate, async (request, reply) => {
    const query = RoutingQuery.safeParse(request.query);
    if (!query.success) return reply.status(400).send(invalid(request));
    const { decisions } = decisionsFor(request, 1);
    return { productName: "Federis AI", generatedAt: new Date().toISOString(), ...routingSeries(decisions, Date.now(), query.data.minutes, ROUTING_BUCKETS) };
  });

  app.get("/api/admin/sovereignty-enforcement/overview", gate, async (request, reply) => {
    const query = WindowQuery.safeParse(request.query);
    if (!query.success) return reply.status(400).send(invalid(request));
    const { tenantId, isPlatformAdmin, decisions } = decisionsFor(request, query.data.days);
    const traffic = summarizeRegions(decisions);

    const policy = (await app.platform.adminRegistry.getOperations()).policies?.[0];
    const pool = app.pg?.pool;
    const publishedAllowedRegions = pool ? await new PostgresSovereigntyPolicyReader(pool).getPublishedAllowedRegions() : null;

    const inScope = (owner: string | undefined) => isPlatformAdmin || !owner || owner === tenantId;
    const usersByRegion: Record<string, number> = {};
    for (const user of app.platform.queryService.listUsers().filter((candidate) => inScope(candidate.tenantId))) {
      usersByRegion[user.region] = (usersByRegion[user.region] ?? 0) + 1;
    }
    // The registry reads tenants as a restricted database role that sees only its own tenant's
    // row, so a platform admin's count over all tenants is read as that role.
    let tenantsByRegion: Record<string, number> = {};
    if (isPlatformAdmin && pool) {
      tenantsByRegion = await countTenantsByRegion(pool);
    } else {
      for (const tenant of (await app.platform.adminRegistry.getAllTenants()).filter((candidate) => inScope(candidate.tenantId))) {
        tenantsByRegion[tenant.dataResidency] = (tenantsByRegion[tenant.dataResidency] ?? 0) + 1;
      }
    }

    const names = new Set([...RegionSchema.options, ...Object.keys(traffic), ...Object.keys(usersByRegion), ...Object.keys(tenantsByRegion), ...(publishedAllowedRegions ?? [])]);
    const regions = [...names].sort().map((region) => ({
      region,
      users: usersByRegion[region] ?? 0,
      tenants: tenantsByRegion[region] ?? 0,
      requests: traffic[region]?.requests ?? 0,
      denied: traffic[region]?.denied ?? 0,
      sovereigntyDenied: traffic[region]?.sovereigntyDenied ?? 0,
      // Whether the published Data Sovereignty policy permits it; null when no policy is published.
      permitted: publishedAllowedRegions ? publishedAllowedRegions.includes(region) : null
    }));

    return {
      productName: "Federis AI",
      generatedAt: new Date().toISOString(),
      windowDays: query.data.days,
      enforcement: {
        sovereignControls: policy ? policy.status : "NOT_CONFIGURED",
        defaultRegion: policy?.defaultRegion ?? null,
        clearanceCeiling: policy?.clearanceCeiling ?? null,
        tenantIsolation: policy?.tenantIsolation ?? null,
        workspaceEntitlement: policy?.workspaceEntitlement ?? null,
        dataDomainIsolation: policy?.dataDomainIsolation ?? null,
        roleBasedModelAccess: policy?.roleBasedModelAccess ?? null,
        publishedAllowedRegions,
        rbiResidency: app.config.FEDERIS_OPA_RBI_ENFORCEMENT,
        policyEngineMode: app.config.FEDERIS_POLICY_ENGINE_MODE
      },
      regions,
      totals: {
        requests: decisions.length,
        denied: decisions.filter((decision) => decision.outcome === "DENIED").length,
        sovereigntyDenied: decisions.filter((decision) => decision.sovereigntyRule).length,
        constrained: decisions.filter((decision) => decision.outcome === "CONSTRAINED").length
      }
    };
  });

  app.get("/api/admin/sovereignty-enforcement/violations", gate, async (request, reply) => {
    const query = ViolationsQuery.safeParse(request.query);
    if (!query.success) return reply.status(400).send(invalid(request));
    const { decisions } = decisionsFor(request, query.data.days);
    const violations = decisions
      .filter((decision) => decision.sovereigntyRule)
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
    return {
      productName: "Federis AI",
      windowDays: query.data.days,
      violations: violations.slice(query.data.offset, query.data.offset + query.data.limit).map((decision) => ({
        requestId: decision.requestId,
        occurredAt: decision.occurredAt,
        targetRegion: decision.targetRegion,
        actorUserId: decision.actorUserId,
        actorName: resolveActor(decision.actorUserId, app.platform.userDirectory).actorName,
        rule: decision.sovereigntyRule!.title,
        ruleId: decision.sovereigntyRule!.policyId,
        reason: decision.sovereigntyRule!.reason
      })),
      total: violations.length,
      limit: query.data.limit,
      offset: query.data.offset
    };
  });
};
