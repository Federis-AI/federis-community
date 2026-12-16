import type { Pool } from "pg";

export type DurableRecord<T> = {
  id: string;
  tenantId: string;
  value: T;
  createdAt: string;
  updatedAt: string;
};

export class PostgresDurableRecordRepository {
  public constructor(private readonly pool: Pool) {}

  public async list<T>(namespace: string, tenantId: string): Promise<Array<DurableRecord<T>>> {
    const result = await this.pool.query(
      `SELECT record_id, tenant_id, payload, created_at, updated_at
         FROM federis_durable_module_records
        WHERE namespace = $1 AND tenant_id = $2
        ORDER BY updated_at DESC, record_id ASC`,
      [namespace, tenantId]
    );
    return result.rows.map((row) => ({
      id: String(row.record_id),
      tenantId: String(row.tenant_id),
      value: row.payload as T,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString()
    }));
  }

  public async get<T>(namespace: string, tenantId: string, id: string): Promise<DurableRecord<T> | undefined> {
    const result = await this.pool.query(
      `SELECT record_id, tenant_id, payload, created_at, updated_at
         FROM federis_durable_module_records
        WHERE namespace = $1 AND tenant_id = $2 AND record_id = $3`,
      [namespace, tenantId, id]
    );
    const row = result.rows[0];
    if (!row) return undefined;
    return {
      id: String(row.record_id),
      tenantId: String(row.tenant_id),
      value: row.payload as T,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString()
    };
  }

  public async upsert<T>(namespace: string, tenantId: string, id: string, value: T): Promise<void> {
    await this.pool.query(
      `INSERT INTO federis_durable_module_records (namespace, tenant_id, record_id, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (namespace, tenant_id, record_id)
       DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [namespace, tenantId, id, JSON.stringify(value)]
    );
  }

  public async delete(namespace: string, tenantId: string, id: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM federis_durable_module_records
        WHERE namespace = $1 AND tenant_id = $2 AND record_id = $3`,
      [namespace, tenantId, id]
    );
    return (result.rowCount ?? 0) > 0;
  }
}
