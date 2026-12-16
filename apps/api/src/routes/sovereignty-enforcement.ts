/**
 * Sovereignty Enforcement API Routes
 *
 * Data residency, geofencing, and jurisdictional controls for multi-tenant
 * sovereign AI platform. Includes Indian sovereignty context with DPDP/RBI
 * compliance and region-specific data localization.
 */

import type { FastifyPluginAsync } from "fastify";
import { requireWriteAccess } from "../middleware/require-role.js";

export const sovereigntyEnforcementRoutes: FastifyPluginAsync = async (app) => {
  // Do not expose static residency or failover claims as a live source of truth.
  app.addHook("preHandler", async (request, reply) => {
    if (app.config.FEDERIS_SOVEREIGNTY_PROVIDER_MODE !== "external") {
      return reply.code(503).send({
        error: "SOVEREIGNTY_PROVIDER_NOT_CONFIGURED",
        message:
          "Sovereignty administration requires a configured external provider. Live state is unavailable."
      });
    }

    // Block AUDIT_OFFICER and ANALYST_L2 from all mutating operations in this plugin.
    const method = request.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      return;
    }
    return requireWriteAccess(app)(request, reply);
  });
  /**
   * GET /api/admin/sovereignty/regions
   * List configured sovereign regions
   */
  app.get(
    "/api/admin/sovereignty/regions",
    { preValidation: [app.authenticate] },
    async (request) => {
      const query = request.query as { status?: string; country?: string };

      const regions = [
        {
          id: "reg-in-north",
          name: "India North",
          code: "IN-NORTH",
          country: "IN",
          jurisdiction: "Republic of India",
          dataCenter: "Mumbai (BOM-1)",
          provider: "On-Premise / Yotta NM1",
          status: "ACTIVE",
          complianceFrameworks: ["DPDP-2023", "RBI-DPSS", "SEBI-LODR", "IT-Act-2000"],
          dataClassifications: ["RESTRICTED", "CONFIDENTIAL", "INTERNAL", "PUBLIC"],
          maxDataRetentionDays: 2555,
          encryptionAtRest: "AES-256-GCM",
          encryptionInTransit: "TLS-1.3",
          keyManagement: "HSM-FIPS-140-2-L3",
          createdAt: "2025-08-01T00:00:00Z",
          tenantsAssigned: 12,
        },
        {
          id: "reg-in-south",
          name: "India South",
          code: "IN-SOUTH",
          country: "IN",
          jurisdiction: "Republic of India",
          dataCenter: "Chennai (MAA-1)",
          provider: "On-Premise / CtrlS Hyperscale",
          status: "ACTIVE",
          complianceFrameworks: ["DPDP-2023", "RBI-DPSS", "IT-Act-2000"],
          dataClassifications: ["RESTRICTED", "CONFIDENTIAL", "INTERNAL", "PUBLIC"],
          maxDataRetentionDays: 2555,
          encryptionAtRest: "AES-256-GCM",
          encryptionInTransit: "TLS-1.3",
          keyManagement: "HSM-FIPS-140-2-L3",
          createdAt: "2025-09-15T00:00:00Z",
          tenantsAssigned: 8,
        },
        {
          id: "reg-in-west",
          name: "India West",
          code: "IN-WEST",
          country: "IN",
          jurisdiction: "Republic of India",
          dataCenter: "Pune (PNQ-1)",
          provider: "On-Premise / NTT India",
          status: "ACTIVE",
          complianceFrameworks: ["DPDP-2023", "RBI-DPSS", "IRDAI-ICT", "IT-Act-2000"],
          dataClassifications: ["RESTRICTED", "CONFIDENTIAL", "INTERNAL", "PUBLIC"],
          maxDataRetentionDays: 2555,
          encryptionAtRest: "AES-256-GCM",
          encryptionInTransit: "TLS-1.3",
          keyManagement: "HSM-FIPS-140-2-L3",
          createdAt: "2025-11-01T00:00:00Z",
          tenantsAssigned: 6,
        },
        {
          id: "reg-in-dr",
          name: "India DR (Disaster Recovery)",
          code: "IN-DR",
          country: "IN",
          jurisdiction: "Republic of India",
          dataCenter: "Hyderabad (HYD-1)",
          provider: "On-Premise / Sify Rack10",
          status: "STANDBY",
          complianceFrameworks: ["DPDP-2023", "RBI-BCP", "IT-Act-2000"],
          dataClassifications: ["RESTRICTED", "CONFIDENTIAL", "INTERNAL", "PUBLIC"],
          maxDataRetentionDays: 2555,
          encryptionAtRest: "AES-256-GCM",
          encryptionInTransit: "TLS-1.3",
          keyManagement: "HSM-FIPS-140-2-L3",
          createdAt: "2026-01-15T00:00:00Z",
          tenantsAssigned: 0,
        },
      ];

      const filtered = regions.filter((r) => {
        if (query.status && r.status !== query.status) return false;
        if (query.country && r.country !== query.country) return false;
        return true;
      });

      return { regions: filtered, total: filtered.length };
    }
  );

  /**
   * POST /api/admin/sovereignty/regions
   * Add sovereign region
   */
  app.post(
    "/api/admin/sovereignty/regions",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const body = request.body as {
        name: string;
        code: string;
        country: string;
        jurisdiction: string;
        dataCenter: string;
        provider: string;
        complianceFrameworks: string[];
        encryptionAtRest?: string;
        keyManagement?: string;
      };

      if (!body.name || !body.code || !body.country || !body.dataCenter) {
        return reply.code(400).send({ error: "name, code, country, and dataCenter are required" });
      }

      const region = {
        id: `reg-${body.code.toLowerCase()}-${Date.now()}`,
        name: body.name,
        code: body.code,
        country: body.country,
        jurisdiction: body.jurisdiction || "Unknown",
        dataCenter: body.dataCenter,
        provider: body.provider || "Unspecified",
        status: "PROVISIONING",
        complianceFrameworks: body.complianceFrameworks || [],
        dataClassifications: ["RESTRICTED", "CONFIDENTIAL", "INTERNAL", "PUBLIC"],
        maxDataRetentionDays: 2555,
        encryptionAtRest: body.encryptionAtRest || "AES-256-GCM",
        encryptionInTransit: "TLS-1.3",
        keyManagement: body.keyManagement || "HSM-FIPS-140-2-L3",
        createdAt: new Date().toISOString(),
        tenantsAssigned: 0,
      };

      return reply.code(201).send(region);
    }
  );

  /**
   * PUT /api/admin/sovereignty/regions/:regionId
   * Update region config
   */
  app.put(
    "/api/admin/sovereignty/regions/:regionId",
    { preValidation: [app.authenticate] },
    async (request) => {
      const { regionId } = request.params as { regionId: string };
      const body = request.body as Record<string, unknown>;

      return {
        id: regionId,
        ...body,
        updatedAt: new Date().toISOString(),
        message: "Region configuration updated successfully",
      };
    }
  );

  /**
   * GET /api/admin/sovereignty/regions/:regionId/compliance
   * Check region compliance status
   */
  app.get(
    "/api/admin/sovereignty/regions/:regionId/compliance",
    { preValidation: [app.authenticate] },
    async (request) => {
      const { regionId } = request.params as { regionId: string };

      return {
        regionId,
        regionName: "India North",
        overallStatus: "COMPLIANT",
        lastAudit: "2026-06-10T04:00:00Z",
        nextScheduledAudit: "2026-06-17T04:00:00Z",
        frameworks: [
          {
            id: "DPDP-2023",
            name: "Digital Personal Data Protection Act, 2023",
            status: "COMPLIANT",
            controls: { total: 42, passed: 42, failed: 0, notApplicable: 0 },
            lastChecked: "2026-06-10T04:00:00Z",
            findings: [],
          },
          {
            id: "RBI-DPSS",
            name: "RBI Data Payment System Storage",
            status: "COMPLIANT",
            controls: { total: 28, passed: 27, failed: 0, notApplicable: 1 },
            lastChecked: "2026-06-10T04:00:00Z",
            findings: [],
          },
          {
            id: "SEBI-LODR",
            name: "SEBI Listing Obligations",
            status: "COMPLIANT_WITH_OBSERVATIONS",
            controls: { total: 15, passed: 14, failed: 0, notApplicable: 1 },
            lastChecked: "2026-06-10T04:00:00Z",
            findings: [
              {
                controlId: "SEBI-LODR-9.3",
                severity: "LOW",
                description: "Board report on IT governance pending quarterly update",
                remediation: "Schedule board presentation before June 30",
              },
            ],
          },
          {
            id: "IT-Act-2000",
            name: "Information Technology Act, 2000 (Amended)",
            status: "COMPLIANT",
            controls: { total: 18, passed: 18, failed: 0, notApplicable: 0 },
            lastChecked: "2026-06-10T04:00:00Z",
            findings: [],
          },
        ],
        dataLocalization: {
          allDataWithinJurisdiction: true,
          crossBorderTransfers: 0,
          pendingTransferRequests: 0,
        },
        encryption: {
          atRestCompliant: true,
          inTransitCompliant: true,
          keyRotationOnSchedule: true,
          lastKeyRotation: "2026-06-01T02:00:00Z",
        },
      };
    }
  );

  /**
   * GET /api/admin/sovereignty/data-residency
   * Current data residency map
   */
  app.get(
    "/api/admin/sovereignty/data-residency",
    { preValidation: [app.authenticate] },
    async () => {
      return {
        policy: "STRICT_LOCALIZATION",
        defaultRegion: "reg-in-north",
        residencyRules: [
          {
            id: "res-rbi-payment",
            description: "All payment system data must remain within India (RBI mandate)",
            dataClassification: "RESTRICTED",
            dataType: "PAYMENT_DATA",
            allowedRegions: ["reg-in-north", "reg-in-south", "reg-in-west"],
            crossBorderAllowed: false,
            regulation: "RBI/DPSS/CO.OD/2018-19",
          },
          {
            id: "res-dpdp-personal",
            description: "Personal data of Indian citizens processed and stored within India",
            dataClassification: "CONFIDENTIAL",
            dataType: "PERSONAL_DATA",
            allowedRegions: ["reg-in-north", "reg-in-south", "reg-in-west"],
            crossBorderAllowed: false,
            regulation: "DPDP Act 2023 Section 16",
          },
          {
            id: "res-model-weights",
            description: "AI model weights and training data for financial services",
            dataClassification: "INTERNAL",
            dataType: "MODEL_ARTIFACTS",
            allowedRegions: ["reg-in-north", "reg-in-south", "reg-in-west"],
            crossBorderAllowed: false,
            regulation: "Internal Policy / RBI AI Guidelines",
          },
          {
            id: "res-embeddings",
            description: "Vector embeddings derived from restricted documents",
            dataClassification: "RESTRICTED",
            dataType: "EMBEDDINGS",
            allowedRegions: ["reg-in-north", "reg-in-west"],
            crossBorderAllowed: false,
            regulation: "DPDP Act 2023 / Data Fiduciary obligations",
          },
          {
            id: "res-audit-logs",
            description: "Audit logs and compliance records",
            dataClassification: "CONFIDENTIAL",
            dataType: "AUDIT_LOGS",
            allowedRegions: ["reg-in-north", "reg-in-south", "reg-in-west", "reg-in-dr"],
            crossBorderAllowed: false,
            regulation: "IT Act 2000 Section 67C / RBI Record Retention",
          },
        ],
        tenantOverrides: [
          {
            tenantId: "tenant-global-bank-01",
            override: "Additional replication to IN-DR for critical payment data",
            approvedBy: "ciso@client.com",
            approvedAt: "2026-03-15T10:00:00Z",
          },
        ],
        updatedAt: "2026-05-20T10:00:00Z",
        updatedBy: "sovereignty-admin@federis.local",
      };
    }
  );

  /**
   * PUT /api/admin/sovereignty/data-residency
   * Update residency rules
   */
  app.put(
    "/api/admin/sovereignty/data-residency",
    { preValidation: [app.authenticate] },
    async (request) => {
      const body = request.body as {
        policy?: string;
        defaultRegion?: string;
        residencyRules?: unknown[];
      };

      return {
        policy: body.policy || "STRICT_LOCALIZATION",
        defaultRegion: body.defaultRegion || "reg-in-north",
        residencyRules: body.residencyRules || [],
        updatedAt: new Date().toISOString(),
        updatedBy: "admin@federis.local",
        message: "Data residency rules updated. Enforcement will be validated within 60 seconds.",
        validationJobId: `val-residency-${Date.now()}`,
      };
    }
  );

  /**
   * GET /api/admin/sovereignty/geofence/rules
   * List geofence rules
   */
  app.get(
    "/api/admin/sovereignty/geofence/rules",
    { preValidation: [app.authenticate] },
    async () => {
      return {
        rules: [
          {
            id: "geo-block-external-api",
            name: "Block External API Calls to Non-India Endpoints",
            type: "EGRESS_BLOCK",
            enabled: true,
            condition: {
              direction: "EGRESS",
              destinationCountries: ["*"],
              excludeCountries: ["IN"],
              protocols: ["HTTPS", "HTTP"],
            },
            action: "BLOCK",
            exceptions: [
              { endpoint: "api.openai.com", reason: "Approved embedding provider", approvedBy: "ciso@federis.local" },
              { endpoint: "api.cohere.ai", reason: "Approved embedding provider", approvedBy: "ciso@federis.local" },
            ],
            createdAt: "2025-10-01T00:00:00Z",
            hitCount: 2841,
          },
          {
            id: "geo-restrict-ingress",
            name: "Restrict Admin Access to India IPs",
            type: "INGRESS_RESTRICT",
            enabled: true,
            condition: {
              direction: "INGRESS",
              allowedCountries: ["IN"],
              allowedCIDRs: ["10.0.0.0/8", "172.16.0.0/12"],
              paths: ["/api/admin/*"],
            },
            action: "BLOCK",
            exceptions: [
              { cidr: "203.0.113.0/24", reason: "VPN exit node for remote team", approvedBy: "it-admin@federis.local" },
            ],
            createdAt: "2025-10-15T00:00:00Z",
            hitCount: 456,
          },
          {
            id: "geo-data-boundary",
            name: "Data Cannot Leave India Boundary",
            type: "DATA_BOUNDARY",
            enabled: true,
            condition: {
              dataClassifications: ["RESTRICTED", "CONFIDENTIAL"],
              monitoredOperations: ["EXPORT", "REPLICATE", "BACKUP_EXTERNAL"],
            },
            action: "BLOCK_AND_ALERT",
            exceptions: [],
            createdAt: "2025-11-01T00:00:00Z",
            hitCount: 12,
          },
          {
            id: "geo-model-inference",
            name: "Model Inference Must Stay In-Region",
            type: "COMPUTE_BOUNDARY",
            enabled: true,
            condition: {
              operations: ["INFERENCE", "FINE_TUNE", "EMBEDDING"],
              allowedRegions: ["reg-in-north", "reg-in-south", "reg-in-west"],
            },
            action: "BLOCK",
            exceptions: [],
            createdAt: "2026-01-10T00:00:00Z",
            hitCount: 0,
          },
        ],
        totalRules: 4,
        enabledRules: 4,
      };
    }
  );

  /**
   * POST /api/admin/sovereignty/geofence/rules
   * Create geofence rule
   */
  app.post(
    "/api/admin/sovereignty/geofence/rules",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const body = request.body as {
        name: string;
        type: string;
        condition: Record<string, unknown>;
        action: string;
        exceptions?: unknown[];
      };

      if (!body.name || !body.type || !body.condition || !body.action) {
        return reply.code(400).send({ error: "name, type, condition, and action are required" });
      }

      const rule = {
        id: `geo-${body.type.toLowerCase()}-${Date.now()}`,
        name: body.name,
        type: body.type,
        enabled: true,
        condition: body.condition,
        action: body.action,
        exceptions: body.exceptions || [],
        createdAt: new Date().toISOString(),
        createdBy: "admin@federis.local",
        hitCount: 0,
      };

      return reply.code(201).send(rule);
    }
  );

  /**
   * DELETE /api/admin/sovereignty/geofence/rules/:ruleId
   * Remove geofence rule
   */
  app.delete(
    "/api/admin/sovereignty/geofence/rules/:ruleId",
    { preValidation: [app.authenticate] },
    async (request) => {
      const { ruleId } = request.params as { ruleId: string };

      return {
        id: ruleId,
        deleted: true,
        deletedAt: new Date().toISOString(),
        deletedBy: "admin@federis.local",
        message: "Geofence rule removed. Network policies updated.",
        warning: "Removing geofence rules may impact data sovereignty compliance. Review required.",
      };
    }
  );

  /**
   * GET /api/admin/sovereignty/violations
   * Data sovereignty violations
   */
  app.get(
    "/api/admin/sovereignty/violations",
    { preValidation: [app.authenticate] },
    async (request) => {
      const query = request.query as { page?: string; limit?: string; severity?: string };
      const page = parseInt(query.page || "1", 10);
      const limit = parseInt(query.limit || "50", 10);

      const violations = [
        {
          id: "sov-viol-001",
          type: "DATA_BOUNDARY_BREACH",
          severity: "CRITICAL",
          timestamp: "2026-06-11T15:22:00Z",
          tenantId: "tenant-finserv-01",
          description: "Attempted replication of payment data to non-India region detected and blocked",
          sourceRegion: "reg-in-north",
          attemptedDestination: "us-east-1 (AWS)",
          dataClassification: "RESTRICTED",
          geofenceRuleId: "geo-data-boundary",
          action: "BLOCKED",
          resolvedAt: "2026-06-11T15:22:01Z",
          rootCause: "Misconfigured backup job attempted cross-border sync",
        },
        {
          id: "sov-viol-002",
          type: "UNAUTHORIZED_EGRESS",
          severity: "HIGH",
          timestamp: "2026-06-11T12:45:00Z",
          tenantId: "tenant-banking-03",
          description: "API call to unauthorized external endpoint blocked",
          sourceRegion: "reg-in-west",
          attemptedDestination: "analytics.external-vendor.com (US)",
          dataClassification: "CONFIDENTIAL",
          geofenceRuleId: "geo-block-external-api",
          action: "BLOCKED",
          resolvedAt: "2026-06-11T12:45:00Z",
          rootCause: "Third-party SDK attempting telemetry upload to US servers",
        },
        {
          id: "sov-viol-003",
          type: "INGRESS_FROM_RESTRICTED_REGION",
          severity: "MEDIUM",
          timestamp: "2026-06-11T08:30:00Z",
          tenantId: "tenant-insurance-02",
          description: "Admin panel access attempt from non-India IP blocked",
          sourceRegion: null,
          attemptedDestination: "reg-in-south",
          dataClassification: null,
          geofenceRuleId: "geo-restrict-ingress",
          action: "BLOCKED",
          resolvedAt: "2026-06-11T08:30:00Z",
          rootCause: "Employee traveling abroad attempted VPN-less admin access",
        },
      ];

      return {
        violations: violations.slice((page - 1) * limit, page * limit),
        total: violations.length,
        page,
        limit,
        summary: {
          last24h: 3,
          last7d: 12,
          last30d: 28,
          allBlocked: true,
          dataExfiltrated: false,
        },
      };
    }
  );

  /**
   * GET /api/admin/sovereignty/routing-zones
   * Live geographical routing metrics for each sovereign zone.
   * Values are deterministic functions of the current minute so the demo
   * looks "live" without Math.random() churn.
   */
  app.get(
    "/api/admin/sovereignty/routing-zones",
    { preValidation: [app.authenticate] },
    async () => {
      const now = new Date();
      const minute = now.getUTCMinutes();  // 0–59
      const hour   = now.getUTCHours();    // 0–23

      // Simple hash helper — keeps values stable within a minute
      const wave = (phase: number, amplitude: number, base: number) =>
        base + Math.round(amplitude * Math.sin(((minute + phase) / 60) * 2 * Math.PI));

      // Latency rises slightly in off-peak hours (midnight IST = ~18:30 UTC)
      const peakFactor = hour >= 3 && hour <= 14 ? 1.0 : 1.3;

      const zones = [
        {
          code: "IN-NORTH",
          name: "North India",
          city: "Delhi (NCR)",
          status: "active" as const,
          activeModels: 5 + ((minute % 3 === 0) ? 1 : 0),
          requestRatePerMin: wave(0, 120, 1240),
          latencyMs: Math.round(48 * peakFactor) + (minute % 7),
          nodes: 12,
          provider: "AWS ap-south-1a",
          lastUpdated: now.toISOString(),
        },
        {
          code: "IN-SOUTH",
          name: "South India",
          city: "Chennai / Hyderabad",
          status: "active" as const,
          activeModels: 3 + ((minute % 5 === 0) ? 1 : 0),
          requestRatePerMin: wave(15, 90, 870),
          latencyMs: Math.round(62 * peakFactor) + (minute % 9),
          nodes: 8,
          provider: "Azure Central India",
          lastUpdated: now.toISOString(),
        },
        {
          code: "IN-WEST",
          name: "West India",
          city: "Mumbai",
          status: "active" as const,
          activeModels: 7 + ((minute % 4 === 0) ? 1 : 0),
          requestRatePerMin: wave(30, 200, 2310),
          latencyMs: Math.round(35 * peakFactor) + (minute % 5),
          nodes: 15,
          provider: "AWS ap-south-1b",
          lastUpdated: now.toISOString(),
        },
        {
          code: "IN-EAST",
          name: "East India",
          city: "Kolkata",
          status: (minute % 20 < 3 ? "degraded" : "active") as "active" | "degraded",
          activeModels: 1 + ((minute % 10 === 0) ? 1 : 0),
          requestRatePerMin: wave(45, 30, 190),
          latencyMs: Math.round(145 * peakFactor) + (minute % 15),
          nodes: 4,
          provider: "GCP asia-south2",
          lastUpdated: now.toISOString(),
        },
      ];

      return { zones, lastUpdated: now.toISOString() };
    }
  );

  /**
   * GET /api/admin/sovereignty/stats
   * Sovereignty posture stats
   */
  app.get(
    "/api/admin/sovereignty/stats",
    { preValidation: [app.authenticate] },
    async () => {
      return {
        overallPosture: "STRONG",
        complianceScore: 97.8,
        regions: {
          total: 4,
          active: 3,
          standby: 1,
          provisioning: 0,
        },
        dataResidency: {
          totalDataAssets: 1847,
          compliant: 1847,
          nonCompliant: 0,
          complianceRate: 1.0,
          dataWithinIndia: "100%",
          crossBorderTransfers: 0,
        },
        geofencing: {
          totalRules: 4,
          enabledRules: 4,
          violationsLast24h: 3,
          violationsLast30d: 28,
          blockRate: 1.0,
          falsePositives: 1,
        },
        encryption: {
          atRestCoverage: 1.0,
          inTransitCoverage: 1.0,
          keyRotationCompliant: true,
          hsmUtilization: 0.42,
          certificatesExpiringSoon: 0,
        },
        tenants: {
          total: 26,
          withSovereigntyConfig: 26,
          withCustomResidencyRules: 4,
          allCompliant: true,
        },
        regulatoryStatus: {
          dpdp2023: { status: "COMPLIANT", lastAudit: "2026-06-10T04:00:00Z" },
          rbiDataLocalization: { status: "COMPLIANT", lastAudit: "2026-06-10T04:00:00Z" },
          sebiCybersecurity: { status: "COMPLIANT_WITH_OBSERVATIONS", lastAudit: "2026-06-05T04:00:00Z" },
          irdaiIct: { status: "COMPLIANT", lastAudit: "2026-06-08T04:00:00Z" },
        },
        lastPostureAssessment: "2026-06-11T04:00:00Z",
        nextScheduledAssessment: "2026-06-12T04:00:00Z",
      };
    }
  );
};
