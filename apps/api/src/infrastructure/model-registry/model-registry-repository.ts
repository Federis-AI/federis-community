import type { Pool } from "pg";
import type { ModelRegisterRequest, ModelUpdateRequest, RegisteredModel } from "@federis/contracts";
import { BaseRepository } from "../base-repository.js";

type ModelRow = {
  id: string;
  tenantId: string;
  modelId: string;
  displayName: string;
  capability: string;
  runtimeTarget: string | null;
  embeddingDimensions: number | null;
  description: string;
  status: string;
  rowVersion: number;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const toModel = (row: ModelRow): RegisteredModel => ({
  id: row.id,
  tenantId: row.tenantId,
  modelId: row.modelId,
  displayName: row.displayName,
  capability: row.capability as RegisteredModel["capability"],
  ...(row.runtimeTarget ? { runtimeTarget: row.runtimeTarget as RegisteredModel["runtimeTarget"] } : {}),
  ...(row.embeddingDimensions !== null ? { embeddingDimensions: row.embeddingDimensions } : {}),
  description: row.description,
  status: row.status as RegisteredModel["status"],
  rowVersion: row.rowVersion,
  ...(row.createdBy ? { createdBy: row.createdBy } : {}),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString()
});

export class ModelRegistryRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  async register(tenantId: string, request: ModelRegisterRequest, createdBy?: string): Promise<RegisteredModel> {
    const id = this.generateId();
    const row = await this.withTransaction<ModelRow>(
      tenantId,
      async (client) => {
        const result = await client.query<ModelRow>(
          `INSERT INTO federis_model_registry (
             id, tenant_id, model_id, display_name, capability,
             runtime_target, embedding_dimensions, description, created_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (tenant_id, model_id) DO UPDATE SET
             display_name = EXCLUDED.display_name,
             capability = EXCLUDED.capability,
             runtime_target = EXCLUDED.runtime_target,
             embedding_dimensions = EXCLUDED.embedding_dimensions,
             description = EXCLUDED.description,
             status = 'active',
             row_version = federis_model_registry.row_version + 1,
             updated_at = NOW()
           RETURNING *`,
          [
            id,
            tenantId,
            request.modelId,
            request.displayName,
            request.capability,
            request.runtimeTarget ?? null,
            request.embeddingDimensions ?? null,
            request.description,
            createdBy ?? null
          ]
        );
        return result.rows[0]!;
      },
      createdBy
    );
    return toModel(row);
  }

  async update(
    tenantId: string,
    modelId: string,
    patch: ModelUpdateRequest,
    actorId?: string
  ): Promise<RegisteredModel | undefined> {
    const sets: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    const push = (column: string, value: unknown) => {
      sets.push(`${column} = $${idx}`);
      values.push(value);
      idx += 1;
    };

    if (patch.displayName !== undefined) push("display_name", patch.displayName);
    if (patch.runtimeTarget !== undefined) push("runtime_target", patch.runtimeTarget);
    if (patch.embeddingDimensions !== undefined) push("embedding_dimensions", patch.embeddingDimensions);
    if (patch.description !== undefined) push("description", patch.description);
    if (patch.status !== undefined) push("status", patch.status);

    if (sets.length === 0) return this.getByModelId(tenantId, modelId);

    sets.push("row_version = row_version + 1", "updated_at = NOW()");
    values.push(tenantId, modelId);

    const row = await this.withTransaction<ModelRow | undefined>(
      tenantId,
      async (client) => {
        const result = await client.query<ModelRow>(
          `UPDATE federis_model_registry SET ${sets.join(", ")}
           WHERE tenant_id = $${idx} AND model_id = $${idx + 1}
           RETURNING *`,
          values
        );
        return result.rows[0];
      },
      actorId
    );
    return row ? toModel(row) : undefined;
  }

  async deactivate(tenantId: string, modelId: string, actorId?: string): Promise<void> {
    await this.withTransaction(
      tenantId,
      async (client) => {
        const result = await client.query<{ id: string }>(
          `UPDATE federis_model_registry SET status = 'inactive', row_version = row_version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND model_id = $2 RETURNING id`,
          [tenantId, modelId]
        );
        return result.rows[0];
      },
      actorId
    );
  }

  async getByModelId(tenantId: string, modelId: string): Promise<RegisteredModel | undefined> {
    const result = await this.readQuery<ModelRow>(
      tenantId,
      `SELECT * FROM federis_model_registry WHERE tenant_id = $1 AND model_id = $2`,
      [tenantId, modelId]
    );
    return result.rows[0] ? toModel(result.rows[0]) : undefined;
  }

  async list(tenantId: string, filters: { capability?: string; status?: string } = {}): Promise<RegisteredModel[]> {
    const conditions = ["tenant_id = $1"];
    const values: unknown[] = [tenantId];
    let idx = 2;
    if (filters.capability) {
      conditions.push(`capability = $${idx}`);
      values.push(filters.capability);
      idx += 1;
    }
    if (filters.status) {
      conditions.push(`status = $${idx}`);
      values.push(filters.status);
      idx += 1;
    }
    const result = await this.readQuery<ModelRow>(
      tenantId,
      `SELECT * FROM federis_model_registry WHERE ${conditions.join(" AND ")} ORDER BY display_name`,
      values
    );
    return result.rows.map(toModel);
  }
}
