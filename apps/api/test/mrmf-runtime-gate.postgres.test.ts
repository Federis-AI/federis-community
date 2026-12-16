import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { BUNDLED_POLICY } from "../src/domain/mrmf/policy/index.js";
import {
  ActiveControlProfileProvider,
  PostgresRuntimeGovernanceSource
} from "../src/infrastructure/mrmf-runtime-gate.js";
import { createMrmfPgContext, describeIfPg, type MrmfPgContext } from "./helpers/mrmf-pg.js";

// F06 against a real database: the runtime cache reads the tenant's published
// control profile and ACTIVE ASSURANCE_RESULT exceptions as federis_app (RLS),
// and migration 0124 refuses open-ended or empty assurance waivers. Dates are
// absolute: vitest.setup.ts fakes the JS clock, the database clock is real.

describeIfPg("MRMF runtime gate source (PostgreSQL)", () => {
  let context: MrmfPgContext;
  let other: MrmfPgContext;
  const modelId = `catalog-model-${randomUUID()}`;

  const insertException = (
    pool: MrmfPgContext["adminPool"],
    tenantId: string,
    values: { type?: string; controls?: string[]; expiresAt?: string | null; status?: string }
  ) =>
    pool.query(
      `INSERT INTO federis_model_exception_approvals
         (id, tenant_id, model_id, exception_type, rationale, approved_by, approved_by_id,
          approved_at, expires_at, status, controls)
       VALUES ($1, $2, $3, $4, 'fixture rationale', 'approver', 'approver-1',
               NOW() - INTERVAL '1 day', $5, $6, $7::text[])`,
      [
        randomUUID(),
        tenantId,
        modelId,
        values.type ?? "ASSURANCE_RESULT",
        values.expiresAt === undefined ? "2099-01-01T00:00:00.000Z" : values.expiresAt,
        values.status ?? "ACTIVE",
        values.controls ?? ["fairness"]
      ]
    );

  beforeAll(async () => {
    context = createMrmfPgContext("mrmf-gate");
    other = createMrmfPgContext("mrmf-gate-other");
    const frameworkId = randomUUID();
    await context.adminPool.query(
      // Published as migration 0137 requires: settings, the RMCB's proof,
      // its verification and an approver (never inferred).
      `INSERT INTO federis_mrmf_framework_versions
         (id, tenant_id, version_number, name, effective_from, review_due_at, created_by,
          publication_status, approved_at, approved_by_id,
          settings_snapshot, settings_sha256, bank_policy_reference, resolution_ref, meeting_date,
          proof_document_uri, proof_sha256, submitted_by_id, submitted_at, verified_by_id, verified_at)
       VALUES ($1, $2, 1, 'Gate test framework', NOW() - INTERVAL '1 day', NOW() + INTERVAL '1 year',
               'fixture', 'PUBLISHED', NOW(), 'approver-1',
               '{}'::jsonb, 'sha256:' || repeat('0', 64), 'MRM-POL-1', 'RMCB-1', CURRENT_DATE - 2,
               'local://evidence/fixture/proof', 'sha256:' || repeat('1', 64), 'uploader-1', NOW(), 'rmcb-1', NOW())`,
      [frameworkId, context.tenantId]
    );
    await context.adminPool.query(
      `INSERT INTO federis_control_profiles
         (tenant_id, framework_id, profile_code, name, tier_threshold, control_overrides,
          approved_at, approved_by_id, created_by)
       VALUES ($1, $2, 'HIGH-OOS', 'High tier out-of-sample', 'TIER_2_HIGH',
               '{"outOfSample": "REQUIRE_PASS"}'::jsonb, NOW(), 'approver-1', 'fixture')`,
      [context.tenantId, frameworkId]
    );
    await insertException(context.adminPool, context.tenantId, { controls: ["fairness", "redTeam"] });
    await insertException(context.adminPool, context.tenantId, {
      status: "REVOKED"
    });
    await insertException(other.adminPool, other.tenantId, { controls: ["drift"] });
  });

  afterAll(async () => {
    await context?.close();
    await other?.close();
  });

  it("loads the published profile and only this tenant's ACTIVE assurance exceptions", async () => {
    const source = new PostgresRuntimeGovernanceSource(context.appPool, 5_000);
    const data = await source.loadTenant(context.tenantId);
    expect(data.publishedOverrides).toEqual({ byTier: { HIGH: { outOfSample: "REQUIRE_PASS" } } });
    expect(data.exceptions).toHaveLength(1);
    expect(data.exceptions[0]).toMatchObject({ modelId, status: "ACTIVE", controls: ["fairness", "redTeam"] });

    const provider = new ActiveControlProfileProvider(source, { warn: vi.fn() }, 60_000, BUNDLED_POLICY);
    await provider.refreshTenant(context.tenantId);
    await provider.refreshTenant(other.tenantId);
    const [view] = provider.viewsFor(context.tenantId);
    expect(view!.profile).toMatchObject({ source: "PUBLISHED", approved: true });
    expect(view!.profile.byTier.HIGH.outOfSample).toBe("REQUIRE_PASS");
    expect(view!.exceptionsByModel.get(modelId)).toHaveLength(1);
    expect(provider.viewsFor(other.tenantId)[0]!.exceptionsByModel.get(modelId)?.[0]?.controls).toEqual(["drift"]);
  });

  it("lists every active tenant as federis_app, not only the RLS default tenant", async () => {
    const expected = await context.adminPool.query<{ tenant_id: string }>(
      "SELECT tenant_id FROM federis_tenants WHERE status = 'ACTIVE' ORDER BY tenant_id"
    );
    const tenants = await new PostgresRuntimeGovernanceSource(context.appPool, 5_000).listTenantIds();
    expect(tenants).toEqual(expected.rows.map((row) => row.tenant_id));
  });

  it("refuses an ASSURANCE_RESULT exception with no controls, an unknown control, or no expiry", async () => {
    for (const values of [{ controls: [] }, { controls: ["fairnes"] }, { expiresAt: null }]) {
      await expect(insertException(context.adminPool, context.tenantId, values)).rejects.toThrow(
        /fmea_assurance_controls_check/
      );
    }
  });
});
