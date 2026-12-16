import { randomUUID } from "node:crypto";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { withTenantTransaction } from "../src/infrastructure/tenant-unit-of-work.js";

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;
const adminUrl = process.env.FEDERIS_POSTGRES_ADMIN_TEST_URL ?? databaseUrl;

describe.runIf(Boolean(databaseUrl && adminUrl))("MRMF Phase 0 PostgreSQL isolation", () => {
  const appPool = new Pool({ connectionString: databaseUrl });
  const adminPool = new Pool({ connectionString: adminUrl });
  const suffix = randomUUID();
  const tenantA = `tenant-a-${suffix}`;
  const tenantB = `tenant-b-${suffix}`;
  const grievanceId = randomUUID();
  const exceptionId = randomUUID();

  beforeAll(async () => {
    await withTenantTransaction(appPool, tenantA, async (client) => {
      await client.query(
        `INSERT INTO federis_consumer_grievances
           (id, tenant_id, submitted_by_user_id, category, subject, description,
            status, submitted_at, updated_at, sla_deadline_at, sla_days, sla_policy_ref)
         VALUES ($1, $2, $3, 'AI_DECISION_ADVERSE', $4, $5, 'OPEN', NOW(), NOW(),
                 NOW() + INTERVAL '45 days', 45, 'test-policy:v1')`,
        [grievanceId, tenantA, `user-${suffix}`, "Model decision grievance", "A model decision requires an evidence-based review."]
      );
      await client.query(
        `INSERT INTO federis_model_exception_approvals
           (id, tenant_id, model_id, exception_type, rationale, approved_by,
            approved_by_id, approved_at, expires_at, evidence_ref, compensating_controls,
            restrictions, owner_user_id, remediation_due_at, status)
         VALUES ($1, $2, $3, 'OTHER', $4, 'Test Approver', $5, NOW(),
                 NOW() + INTERVAL '30 days', 'evidence://phase0/test', '["manual review"]'::jsonb,
                 '["test channel only"]'::jsonb, $6, NOW() + INTERVAL '20 days', 'ACTIVE')`,
        [exceptionId, tenantA, `model-${suffix}`, "A documented test exception with sufficient rationale for database validation.", `approver-${suffix}`, `owner-${suffix}`]
      );
    });
  });

  afterAll(async () => {
    await adminPool.query("DELETE FROM federis_consumer_grievances WHERE id = $1", [grievanceId]);
    await adminPool.query("DELETE FROM federis_model_exception_approvals WHERE id = $1", [exceptionId]);
    await Promise.all([appPool.end(), adminPool.end()]);
  });

  it("returns grievance and exception records only in their owning tenant", async () => {
    const visibleToA = await withTenantTransaction(appPool, tenantA, async (client) => {
      const grievance = await client.query(
        "SELECT id, sla_days, sla_policy_ref FROM federis_consumer_grievances WHERE id = $1",
        [grievanceId]
      );
      const exception = await client.query(
        "SELECT id, status FROM federis_model_exception_approvals WHERE id = $1",
        [exceptionId]
      );
      return { grievance: grievance.rows, exception: exception.rows };
    });
    expect(visibleToA.grievance).toEqual([
      expect.objectContaining({ id: grievanceId, sla_days: 45, sla_policy_ref: "test-policy:v1" })
    ]);
    expect(visibleToA.exception).toEqual([
      expect.objectContaining({ id: exceptionId, status: "ACTIVE" })
    ]);

    const visibleToB = await withTenantTransaction(appPool, tenantB, async (client) => {
      const grievance = await client.query(
        "SELECT id FROM federis_consumer_grievances WHERE id = $1",
        [grievanceId]
      );
      const exception = await client.query(
        "SELECT id FROM federis_model_exception_approvals WHERE id = $1",
        [exceptionId]
      );
      return { grievance: grievance.rows, exception: exception.rows };
    });
    expect(visibleToB).toEqual({ grievance: [], exception: [] });
  });
});
