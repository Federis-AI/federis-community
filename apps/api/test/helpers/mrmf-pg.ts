import { randomUUID } from "node:crypto";

import { Pool } from "pg";
import { describe } from "vitest";

// Shared fixture for MRMF PostgreSQL tests. Writes under test go through
// appPool (federis_app, RLS enforced); fixtures are seeded through adminPool.
// Each context uses a fresh tenant id so suites never see each other's rows.

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;
const adminUrl = process.env.FEDERIS_POSTGRES_ADMIN_TEST_URL ?? databaseUrl;

export const hasMrmfPg = Boolean(databaseUrl && adminUrl);

/** describe() that runs only when the PostgreSQL test URLs are configured. */
export const describeIfPg = describe.runIf(hasMrmfPg);

export type SeededCatalogModel = { modelCatalogId: string; modelName: string };

export type SeedMrmfModelInput = {
  ownerUserId: string;
  developerUserId?: string | null;
  modelCatalogId?: string;
  lifecycleState?: string;
  modelType?: string;
  // Lifecycle gates (migration 0131) a model normally has met by the time it
  // is validated or released; on by default so a test of another rule is not
  // stopped by them. A test of the gate itself turns its record off.
  /** §26: an approved business case (so the model may leave PROPOSED). */
  approvedBusinessCase?: boolean;
  /** §28: dataset lineage for every version (so a trained model's validation may be accepted). */
  datasetLineage?: boolean;
};

export type SeededMrmfModel = { modelId: string; modelCatalogId: string; logicalId: string };

export type MrmfPgContext = {
  appPool: Pool;
  adminPool: Pool;
  tenantId: string;
  seedCatalogModel(): Promise<SeededCatalogModel>;
  seedMrmfModel(input: SeedMrmfModelInput): Promise<SeededMrmfModel>;
  close(): Promise<void>;
};

export const createMrmfPgContext = (tenantPrefix = "mrmf-test"): MrmfPgContext => {
  if (!databaseUrl || !adminUrl) {
    throw new Error("FEDERIS_POSTGRES_TEST_URL is required; wrap the suite in describeIfPg");
  }
  const appPool = new Pool({ connectionString: databaseUrl });
  const adminPool = new Pool({ connectionString: adminUrl });
  const tenantId = `${tenantPrefix}-${randomUUID()}`;

  const seedCatalogModel = async (): Promise<SeededCatalogModel> => {
    const modelCatalogId = randomUUID();
    const modelName = `model-${modelCatalogId}`;
    await adminPool.query(
      "INSERT INTO federis_model_catalog (model_id, tenant_id, model_name) VALUES ($1, $2, $3)",
      [modelCatalogId, tenantId, modelName]
    );
    return { modelCatalogId, modelName };
  };

  const seedMrmfModel = async (input: SeedMrmfModelInput): Promise<SeededMrmfModel> => {
    const modelCatalogId = input.modelCatalogId ?? (await seedCatalogModel()).modelCatalogId;
    const modelId = randomUUID();
    const logicalId = `logical-${modelId}`;
    await adminPool.query(
      `INSERT INTO federis_mrmf_models
         (id, tenant_id, model_catalog_id, logical_id, model_type, origin,
          owner_user_id, developer_user_id, intended_use, lifecycle_state, created_by)
       VALUES ($1, $2, $3, $4, $9, 'INTERNAL', $5, $6, $7, $8, $5)`,
      [
        modelId,
        tenantId,
        modelCatalogId,
        logicalId,
        input.ownerUserId,
        input.developerUserId ?? null,
        "MRMF test fixture use",
        input.lifecycleState ?? "PROPOSED",
        input.modelType ?? "ML"
      ]
    );
    if (input.approvedBusinessCase ?? true) {
      await adminPool.query(
        `INSERT INTO federis_business_cases
           (tenant_id, model_id, rationale, objectives, scope, alternatives_considered, cost_benefit, fairness_ethics_assessment,
            proposed_by_id, status, decided_by_id, decided_at, decision_rationale)
         VALUES ($1, $2, 'Fixture', 'Fixture', 'Fixture', 'Fixture', 'Fixture', 'Fixture', $3, 'APPROVED', 'fixture-approver', NOW(), 'Fixture')`,
        [tenantId, modelId, input.ownerUserId]
      );
    }
    if (input.datasetLineage ?? true) {
      await adminPool.query(
        `INSERT INTO federis_dataset_lineage
           (tenant_id, model_id, dataset_name, source, legal_basis, licence, quality_checks, representativeness_notes, recorded_by_id)
         VALUES ($1, $2, 'fixture-data', 'Fixture source', 'Fixture basis', 'internal', '[{"check":"completeness"}]', 'Fixture', $3)`,
        [tenantId, modelId, input.ownerUserId]
      );
    }
    return { modelId, modelCatalogId, logicalId };
  };

  return {
    appPool,
    adminPool,
    tenantId,
    seedCatalogModel,
    seedMrmfModel,
    close: async () => {
      await Promise.all([appPool.end(), adminPool.end()]);
    }
  };
};
