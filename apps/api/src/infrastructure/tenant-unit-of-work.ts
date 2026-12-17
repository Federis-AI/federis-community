import type { Pool, PoolClient } from "pg";
import { LOCAL_DEMO_SYSTEM_TENANT_ID } from "../domain/defaults.js";

export class TenantContextRequiredError extends Error {
  constructor() {
    super("A verified tenant claim is required for this operation.");
    this.name = "TenantContextRequiredError";
  }
}

export const requireTenantId = (
  tenantId: string | undefined,
  deploymentProfile: string
): string => {
  const normalized = tenantId?.trim();
  if (normalized) return normalized;
  if (deploymentProfile === "local-demo") return LOCAL_DEMO_SYSTEM_TENANT_ID;
  throw new TenantContextRequiredError();
};

/**
 * Runs one tenant-scoped unit of work. The local transaction setting is reset
 * automatically on commit/rollback, and a connection that could not be rolled
 * back is closed, so a pooled connection cannot leak tenant context into a
 * later request.
 */
export const withTenantTransaction = async <T>(
  pool: Pool,
  tenantId: string,
  operation: (client: PoolClient) => Promise<T>
): Promise<T> => {
  const normalizedTenantId = tenantId.trim();
  if (!normalizedTenantId) throw new TenantContextRequiredError();

  const client = await pool.connect();
  let contextLeftOver = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config($1, $2, true)", [
      "app.current_tenant_id",
      normalizedTenantId
    ]);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // Without the rollback the connection still carries this tenant's context:
    // close it, and report the failure that led here.
    await client.query("ROLLBACK").catch(() => {
      contextLeftOver = true;
    });
    throw error;
  } finally {
    client.release(contextLeftOver);
  }
};
