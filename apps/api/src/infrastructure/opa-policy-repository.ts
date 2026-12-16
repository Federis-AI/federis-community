import type { Pool } from "pg";
import type { RegoPolicy } from "./opa-bundle-sync.js";

export class PostgresOpaPolicyRepository {
  constructor(private readonly pool: Pool) {}

  async list(tenantId = "platform"): Promise<RegoPolicy[]> {
    const result = await this.pool.query(
      `SELECT policy_id, name, path, rego, version, content_hash,
              created_at, updated_at, created_by, status, validation_errors
       FROM federis_opa_policies
       WHERE tenant_id = $1
       ORDER BY updated_at DESC`,
      [tenantId]
    );
    return result.rows.map((row) => ({
      id: String(row.policy_id),
      name: String(row.name),
      path: String(row.path),
      rego: String(row.rego),
      version: Number(row.version),
      contentHash: String(row.content_hash),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
      createdBy: String(row.created_by),
      status: row.status,
      validationErrors: Array.isArray(row.validation_errors)
        ? row.validation_errors.map(String)
        : undefined
    })) as RegoPolicy[];
  }

  async upsert(policy: RegoPolicy, tenantId = "platform"): Promise<void> {
    await this.pool.query(
      `INSERT INTO federis_opa_policies
        (policy_id, tenant_id, name, path, rego, version, content_hash,
         created_at, updated_at, created_by, status, validation_errors)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
       ON CONFLICT (tenant_id, policy_id) DO UPDATE SET
         name = EXCLUDED.name,
         path = EXCLUDED.path,
         rego = EXCLUDED.rego,
         version = EXCLUDED.version,
         content_hash = EXCLUDED.content_hash,
         updated_at = EXCLUDED.updated_at,
         status = EXCLUDED.status,
         validation_errors = EXCLUDED.validation_errors`,
      [
        policy.id,
        tenantId,
        policy.name,
        policy.path,
        policy.rego,
        policy.version,
        policy.contentHash,
        policy.createdAt,
        policy.updatedAt,
        policy.createdBy,
        policy.status,
        JSON.stringify(policy.validationErrors ?? [])
      ]
    );
  }

  async delete(policyId: string, tenantId = "platform"): Promise<void> {
    await this.pool.query(
      "DELETE FROM federis_opa_policies WHERE tenant_id = $1 AND policy_id = $2",
      [tenantId, policyId]
    );
  }

  /**
   * Raw Rego source for every policy currently deployed (status=ACTIVE).
   * Used to discover admin-authored dynamic policies to query at decision
   * time — see resolveDynamicPolicyPackages in policy-engine.ts.
   */
  async listActiveRego(tenantId = "platform"): Promise<string[]> {
    const result = await this.pool.query(
      `SELECT rego FROM federis_opa_policies WHERE tenant_id = $1 AND status = 'ACTIVE'`,
      [tenantId]
    );
    return result.rows.map((row) => String(row.rego));
  }
}
