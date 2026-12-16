import type { Pool } from "pg";
import type { GuardModelMode, ModelRoleAssignment, ModelRoleAssignmentUpdateRequest } from "@federis/contracts";

/** What's stored: the request plus how the guard model is asked (worked out by the service). */
export type ModelRoleAssignmentPatch = ModelRoleAssignmentUpdateRequest & { guardModelMode?: GuardModelMode | null };
import { withTenantTransaction } from "../tenant-unit-of-work.js";

type RoleRow = {
  tenantId: string;
  intentClassificationModelId: string | null;
  embeddingModelId: string | null;
  searchModelId: string | null;
  guardModelId: string | null;
  guardModelMode: "judge" | "guard" | null;
  updatedBy: string | null;
  updatedAt: Date;
};

const toAssignment = (row: RoleRow): ModelRoleAssignment => ({
  tenantId: row.tenantId,
  ...(row.intentClassificationModelId ? { intentClassificationModelId: row.intentClassificationModelId } : {}),
  ...(row.embeddingModelId ? { embeddingModelId: row.embeddingModelId } : {}),
  ...(row.searchModelId ? { searchModelId: row.searchModelId } : {}),
  ...(row.guardModelId ? { guardModelId: row.guardModelId } : {}),
  ...(row.guardModelMode ? { guardModelMode: row.guardModelMode } : {}),
  ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}),
  updatedAt: row.updatedAt.toISOString()
});

// Deliberately not a BaseRepository subclass — a singleton-per-tenant
// settings row with no independent lifecycle (create/list/paginate) beyond
// "get the current row" / "upsert it", so the audit/outbox mutation
// machinery BaseRepository exists for doesn't apply here the way it does
// for a real aggregate like the database catalog.
export class ModelRoleAssignmentRepository {
  constructor(private readonly pool: Pool) {}

  async get(tenantId: string): Promise<ModelRoleAssignment | undefined> {
    const row = await withTenantTransaction(this.pool, tenantId, async (client) => {
      const result = await client.query<RoleRow>(
        `SELECT tenant_id AS "tenantId",
                intent_classification_model_id AS "intentClassificationModelId",
                embedding_model_id AS "embeddingModelId",
                search_model_id AS "searchModelId",
                guard_model_id AS "guardModelId",
                guard_model_mode AS "guardModelMode",
                updated_by AS "updatedBy",
                updated_at AS "updatedAt"
           FROM federis_model_role_assignment WHERE tenant_id = $1`,
        [tenantId]
      );
      return result.rows[0];
    });
    return row ? toAssignment(row) : undefined;
  }

  async upsert(
    tenantId: string,
    patch: ModelRoleAssignmentPatch,
    actorId?: string
  ): Promise<ModelRoleAssignment> {
    // null clears the field, undefined leaves it untouched, a string sets
    // it — COALESCE only helps for "untouched," so undefined fields are
    // simply left out of the SET list entirely rather than relying on
    // COALESCE(EXCLUDED.x, current.x), which can't distinguish "the admin
    // explicitly cleared this" from "the admin didn't mention this."
    const row = await withTenantTransaction(this.pool, tenantId, async (client) => {
      const existing = await client.query<{ tenant_id: string }>(
        `SELECT tenant_id FROM federis_model_role_assignment WHERE tenant_id = $1`,
        [tenantId]
      );

      if (existing.rows.length === 0) {
        const result = await client.query<RoleRow>(
          `INSERT INTO federis_model_role_assignment
             (tenant_id, intent_classification_model_id, embedding_model_id, search_model_id, guard_model_id, guard_model_mode, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           RETURNING tenant_id AS "tenantId",
                     intent_classification_model_id AS "intentClassificationModelId",
                     embedding_model_id AS "embeddingModelId",
                     search_model_id AS "searchModelId",
                     guard_model_id AS "guardModelId",
                     guard_model_mode AS "guardModelMode",
                     updated_by AS "updatedBy",
                     updated_at AS "updatedAt"`,
          [
            tenantId,
            patch.intentClassificationModelId ?? null,
            patch.embeddingModelId ?? null,
            patch.searchModelId ?? null,
            patch.guardModelId ?? null,
            patch.guardModelMode ?? null,
            actorId ?? null
          ]
        );
        return result.rows[0]!;
      }

      const sets: string[] = ["updated_by = $2", "updated_at = NOW()"];
      const values: unknown[] = [tenantId, actorId ?? null];
      let idx = 3;
      if (patch.intentClassificationModelId !== undefined) {
        sets.push(`intent_classification_model_id = $${idx}`);
        values.push(patch.intentClassificationModelId);
        idx += 1;
      }
      if (patch.embeddingModelId !== undefined) {
        sets.push(`embedding_model_id = $${idx}`);
        values.push(patch.embeddingModelId);
        idx += 1;
      }
      if (patch.searchModelId !== undefined) {
        sets.push(`search_model_id = $${idx}`);
        values.push(patch.searchModelId);
        idx += 1;
      }
      if (patch.guardModelId !== undefined) {
        sets.push(`guard_model_id = $${idx}`);
        values.push(patch.guardModelId);
        idx += 1;
      }
      if (patch.guardModelMode !== undefined) {
        sets.push(`guard_model_mode = $${idx}`);
        values.push(patch.guardModelMode);
        idx += 1;
      }

      const result = await client.query<RoleRow>(
        `UPDATE federis_model_role_assignment SET ${sets.join(", ")}
         WHERE tenant_id = $1
         RETURNING tenant_id AS "tenantId",
                   intent_classification_model_id AS "intentClassificationModelId",
                   embedding_model_id AS "embeddingModelId",
                   search_model_id AS "searchModelId",
                   guard_model_id AS "guardModelId",
                   guard_model_mode AS "guardModelMode",
                   updated_by AS "updatedBy",
                   updated_at AS "updatedAt"`,
        values
      );
      return result.rows[0]!;
    });
    return toAssignment(row);
  }
}
