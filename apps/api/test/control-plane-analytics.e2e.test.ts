import { ControlPlaneAnalyticsResponseSchema, ObservabilityOverviewSchema } from "@federis/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { routeTemplate } from "../src/routes/control-plane-analytics.js";

describe("Federis control-plane analytics", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it("aggregates audited usage and control outcomes by department", async () => {
    await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question: "Summarize drone activity in the western corridor.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });

    await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question: "Show Pacific theater readiness.",
        targetRegion: "US",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/analytics/control-plane?range=24h&bucket=hour&groupBy=department"
    });
    const body = ControlPlaneAnalyticsResponseSchema.parse(response.json());

    expect(response.statusCode).toBe(200);
    expect(body.source).toBe("audit-vault");
    expect(body.auditIntegrity.verified).toBe(true);
    expect(body.totals.requests).toBe(2);
    expect(body.activity.governedAiRequests).toBe(2);
    expect(body.totals.estimatedTokens).toBeGreaterThan(0);
    expect(body.breakdown.some((item) => item.department === "Air Surveillance Directorate")).toBe(true);
    expect(body.controlOutcomes.policy.ALLOW).toBeGreaterThan(0);
    expect(body.series.length).toBeGreaterThan(0);
  });

  it("separates governed AI requests from audited administrative operations", async () => {
    await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question: "Summarize governed policy documents.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });

    await app.inject({
      method: "POST",
      url: "/api/admin/users",
      payload: {
        actorId: "policy_admin",
        actorRole: "PLATFORM_ADMIN",
        reason: "Analytics classification test",
        name: "Analytics Test User",
        roleId: "role_platform_admin",
        department: "Governance",
        permissions: []
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/analytics/control-plane?range=24h&bucket=hour&groupBy=department"
    });
    const body = ControlPlaneAnalyticsResponseSchema.parse(response.json());

    expect(body.totals.requests).toBe(1);
    expect(body.activity.governedAiRequests).toBe(1);
    expect(body.activity.auditedOperations).toBeGreaterThanOrEqual(2);
    expect(body.activity.channels.some((item) => item.key === "admin")).toBe(true);
    expect(body.activity.features.some((item) => item.key === "governed-ai")).toBe(true);
  });

  it("supports user-level timescale grouping", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/admin/analytics/control-plane?range=30d&bucket=day&groupBy=user"
    });
    const body = ControlPlaneAnalyticsResponseSchema.parse(response.json());

    expect(response.statusCode).toBe(200);
    expect(body.window.groupBy).toBe("user");
    expect(body.measurement.note).toContain("estimated");
  });

  it("names an operation by its route: ids out, so the same operation groups together", () => {
    expect(routeTemplate("/api/chat/conversations/chat_c1d5b047-bd9e-4d3c-accc-6a0fe03034ce/messages/stream")).toBe("/api/chat/conversations/:id/messages/stream");
    expect(routeTemplate("/api/admin/models/federis-fraud-risk/decommission")).toBe("/api/admin/models/:id/decommission");
    expect(routeTemplate("/api/admin/models/discover-capabilities")).toBe("/api/admin/models/discover-capabilities");
    expect(routeTemplate("/anything/at/all", "/api/admin/models/:modelId")).toBe("/api/admin/models/:modelId");
  });

  it("reports models, departments and the cost method alongside usage", async () => {
    const response = await app.inject({ method: "GET", url: "/api/admin/analytics/control-plane?range=30d&bucket=day&groupBy=department" });
    const body = ControlPlaneAnalyticsResponseSchema.parse(response.json());
    expect(response.statusCode).toBe(200);
    // Every catalog model is listed, used or not.
    const catalog = await app.platform.adminRegistry.getModelCatalog();
    expect(body.models.map((model) => model.modelId).sort()).toEqual(expect.arrayContaining(catalog.models.map((model) => model.id).sort()));
    expect(body.cost.method).toContain("GPU time");
  });

  it("lists exporters, request traces and exported metrics for observability", async () => {
    await app.inject({
      method: "POST",
      url: "/api/admin/users",
      payload: { actorId: "policy_admin", actorRole: "PLATFORM_ADMIN", reason: "Observability trace test", name: "Trace Test User", roleId: "role_platform_admin", department: "Governance", permissions: [] }
    });
    const response = await app.inject({ method: "GET", url: "/api/admin/analytics/observability" });
    const body = ObservabilityOverviewSchema.parse(response.json());
    expect(response.statusCode).toBe(200);
    expect(body.exporters.find((exporter) => exporter.id === "prometheus")).toMatchObject({ status: "HEALTHY", endpoint: "/metrics" });
    expect(body.exporters.find((exporter) => exporter.id === "otlp")?.status).toBe("DISABLED");
    // The request, by its route, with its status.
    expect(body.traces.find((trace) => trace.operation === "POST /api/admin/users")).toMatchObject({ status: "OK", service: "federis-api" });
  });
});
