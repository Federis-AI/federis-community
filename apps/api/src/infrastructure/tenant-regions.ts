import type { Pool } from "pg";

// How many tenants each region holds, over all tenants. federis_tenants is
// visible in full only to the platform-admin role (migration 0007), so this
// read-only count runs as that role for the length of its transaction. Only
// call it for a caller who is a platform admin.

const READ_TIMEOUT_MS = 5000;

export const countTenantsByRegion = async (pool: Pool): Promise<Record<string, number>> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_user_role', 'platform-admin', true)");
    await client.query(`SELECT set_config('statement_timeout', '${READ_TIMEOUT_MS}', true)`);
    const result = await client.query<{ data_residency: string; count: string }>(
      "SELECT data_residency, COUNT(*) AS count FROM federis_tenants GROUP BY data_residency"
    );
    await client.query("COMMIT");
    return Object.fromEntries(result.rows.map((row) => [row.data_residency, Number(row.count)]));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};
