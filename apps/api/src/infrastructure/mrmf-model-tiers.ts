import {
  aiModelCondition,
  catalogTierOf,
  modelTierOf,
  type AssessmentTier,
  type ModelScope,
  type ModelTier
} from "../domain/mrmf/model-scope.js";
import type { LedgerTier } from "../domain/mrmf/policy/index.js";

// Reads the tier each in-scope ledger model is counted at, for the RMCB
// report and the enterprise risk exposure alike. `query` runs on the
// caller's tenant transaction (RLS); row keys are single words so a
// camel-casing reader returns them unchanged.

/** Every in-scope ledger model at the one tier it is counted at (modelTierOf). */
export const loadModelTiers = async (
  query: (sql: string, values: unknown[]) => Promise<{ rows: Array<{ logical: string; calculated: LedgerTier | null; confirmed: LedgerTier | null }> }>,
  tenantId: string,
  scope: ModelScope
): Promise<ModelTier[]> => {
  const result = await query(
    `SELECT m.logical_id AS logical, a.calculated_tier AS calculated, a.confirmed_tier AS confirmed
       FROM federis_mrmf_models m
       LEFT JOIN federis_risk_assessments a ON a.tenant_id = m.tenant_id AND a.model_id = m.id
      WHERE m.tenant_id::text = $1 AND m.lifecycle_state NOT IN ('DECOMMISSIONED', 'REJECTED')
        AND ${aiModelCondition("m")}
      ORDER BY m.logical_id, a.assessed_at DESC NULLS LAST, a.assessment_number DESC NULLS LAST`,
    [tenantId]
  );
  const byModel = new Map<string, AssessmentTier[]>();
  for (const row of result.rows) {
    if (!scope.inScope(row.logical)) continue;
    const assessments = byModel.get(row.logical) ?? [];
    if (row.calculated) assessments.push({ calculatedTier: row.calculated, confirmedTier: row.confirmed });
    byModel.set(row.logical, assessments);
  }
  return [...byModel.entries()].map(([logicalId, assessments]) =>
    modelTierOf(logicalId, assessments, catalogTierOf(scope.record(logicalId)))
  );
};
