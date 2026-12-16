import { afterAll, expect, it } from "vitest";

import { asInvariantViolation } from "../src/domain/mrmf/policy/index.js";
import { createMrmfPgContext, describeIfPg, type MrmfPgContext } from "./helpers/mrmf-pg.js";

// bdd-specs/mrmf/retention.feature: "The database blocks deleting a retained
// inventory record". Deletes run as federis_app (RLS enforced) so the test
// proves no application write path can remove a retained record.

describeIfPg("MRMF retention triggers (PostgreSQL)", () => {
  let context: MrmfPgContext;
  const getContext = () => (context ??= createMrmfPgContext("mrmf-retention"));

  afterAll(async () => {
    await context?.close();
  });

  const setRetention = async (modelId: string, retainUntil: string | null, legalHold = false) => {
    await getContext().adminPool.query(
      `UPDATE federis_mrmf_models
          SET retain_until = $2, legal_hold_active = $3, legal_hold_reason = CASE WHEN $3 THEN 'Litigation 2026/114' END
        WHERE id = $1`,
      [modelId, retainUntil, legalHold]
    );
  };

  // Runs a statement as federis_app inside a transaction scoped to the tenant.
  const asApp = async (sql: string, params: unknown[]) => {
    const { appPool, tenantId } = getContext();
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
      const result = await client.query(sql, params);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };

  const deleteModelAsApp = (modelId: string) => asApp("DELETE FROM federis_mrmf_models WHERE id = $1", [modelId]);

  const expectRetentionViolation = async (promise: Promise<unknown>, message: string) => {
    const error = await promise.then(
      () => null,
      (err: unknown) => err
    );
    expect(error).not.toBeNull();
    expect((error as { code?: string }).code).toBe("P0001");
    expect((error as Error).message).toBe(`MRMF_INVARIANT: ${message}`);
    expect(asInvariantViolation(error)?.message).toBe(message);
  };

  it("blocks deleting an inventory record whose retain_until is in the future", async () => {
    const { modelId } = await getContext().seedMrmfModel({ ownerUserId: "owner-1" });
    await setRetention(modelId, "2036-10-19T00:00:00Z");
    await expectRetentionViolation(deleteModelAsApp(modelId), "model inventory record is under retention");
  });

  it("blocks deleting an inventory record with no retain_until (fails closed)", async () => {
    const { modelId } = await getContext().seedMrmfModel({ ownerUserId: "owner-1" });
    await expectRetentionViolation(deleteModelAsApp(modelId), "model inventory record is under retention");
  });

  it("blocks deleting an inventory record under legal hold even after retain_until", async () => {
    const { modelId } = await getContext().seedMrmfModel({ ownerUserId: "owner-1" });
    await setRetention(modelId, "2020-01-01T00:00:00Z", true);
    await expectRetentionViolation(deleteModelAsApp(modelId), "model inventory record is under retention");
  });

  it("allows the delete once retain_until has passed and no legal hold is active", async () => {
    // No lifecycle records: those are regulatory records that keep the model row (RESTRICT).
    const { modelId } = await getContext().seedMrmfModel({ ownerUserId: "owner-1", approvedBusinessCase: false, datasetLineage: false });
    await setRetention(modelId, "2020-01-01T00:00:00Z");
    const result = await deleteModelAsApp(modelId);
    expect(result.rowCount).toBe(1);
  });

  it("blocks deleting a validation report while its model is under retention", async () => {
    const { adminPool, tenantId, seedMrmfModel } = getContext();
    // A recorded developer independent of validator-1: validation cases need
    // one (migration 0122 independence trigger).
    const { modelId } = await seedMrmfModel({ ownerUserId: "owner-1", developerUserId: "developer-1" });
    await setRetention(modelId, "2036-10-19T00:00:00Z");
    const caseRow = await adminPool.query<{ id: string }>(
      `INSERT INTO federis_validation_cases
         (tenant_id, case_ref, model_id, validation_purpose, scope_description, validation_method,
          assigned_validator_id, start_date, target_completion_date, created_by)
       VALUES ($1, $2, $3, 'Initial validation', 'Full scope', 'INDEPENDENT', 'validator-1', NOW(), NOW() + interval '30 days', 'owner-1')
       RETURNING id`,
      [tenantId, `VC-${modelId}`, modelId]
    );
    const reportRow = await adminPool.query<{ id: string }>(
      `INSERT INTO federis_validation_reports
         (tenant_id, case_id, report_version, report_type, executive_summary, methodology,
          scope_and_limitations, overall_conclusion, recommendation, draft_author_id)
       VALUES ($1, $2, 1, 'VALIDATION_REPORT', 'Summary', 'Method', 'Scope', 'Fit for use', 'Approve', 'validator-1')
       RETURNING id`,
      [tenantId, caseRow.rows[0]!.id]
    );

    await expectRetentionViolation(
      asApp("DELETE FROM federis_validation_reports WHERE id = $1", [reportRow.rows[0]!.id]),
      "validation report is under retention with its model inventory record"
    );

    await setRetention(modelId, "2020-01-01T00:00:00Z");
    const deleted = await asApp("DELETE FROM federis_validation_reports WHERE id = $1", [reportRow.rows[0]!.id]);
    expect(deleted.rowCount).toBe(1);
  });
});
