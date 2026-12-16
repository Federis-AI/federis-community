import type { Pool } from "pg";
import type {
  DatabaseCatalogEntry,
  DatabaseRegisterRequest,
  DatabaseUpdateRequest
} from "@federis/contracts";
import { BaseRepository } from "../base-repository.js";

type CatalogRow = {
  id: string;
  databaseId: string;
  tenantId: string;
  displayName: string;
  databaseType: string;
  host: string;
  port: number;
  databaseName: string;
  username: string;
  sslMode: string | null;
  authSource: string | null;
  credentialRef: string;
  environment: string;
  region: string;
  businessDomains: string[];
  description: string;
  status: string;
  capabilities: Record<string, unknown>;
  schemaVersion: number;
  lastSchemaSyncAt: Date | null;
  lastHealthCheckAt: Date | null;
  healthStatus: string;
  rowVersion: number;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const toEntry = (row: CatalogRow): DatabaseCatalogEntry => ({
  databaseId: row.databaseId,
  tenantId: row.tenantId,
  displayName: row.displayName,
  databaseType: row.databaseType as DatabaseCatalogEntry["databaseType"],
  connectionRef: {
    host: row.host,
    port: row.port,
    databaseName: row.databaseName,
    username: row.username,
    ...(row.sslMode ? { sslMode: row.sslMode } : {}),
    ...(row.authSource ? { authSource: row.authSource } : {})
  },
  credentialRef: row.credentialRef,
  environment: row.environment as DatabaseCatalogEntry["environment"],
  region: row.region,
  businessDomains: row.businessDomains ?? [],
  description: row.description,
  status: row.status as DatabaseCatalogEntry["status"],
  capabilities: {
    readOnly: true,
    supportsJoins: true,
    supportsAggregations: true,
    supportsTimeSeries: false,
    sourceKind: "primary",
    dataFreshness: "real_time",
    ...(row.capabilities ?? {})
  } as DatabaseCatalogEntry["capabilities"],
  schemaVersion: row.schemaVersion,
  ...(row.lastSchemaSyncAt ? { lastSchemaSyncAt: row.lastSchemaSyncAt.toISOString() } : {}),
  ...(row.lastHealthCheckAt ? { lastHealthCheckAt: row.lastHealthCheckAt.toISOString() } : {}),
  healthStatus: row.healthStatus as DatabaseCatalogEntry["healthStatus"],
  rowVersion: row.rowVersion,
  ...(row.createdBy ? { createdBy: row.createdBy } : {}),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString()
});

export class DatabaseCatalogRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  async register(request: DatabaseRegisterRequest): Promise<DatabaseCatalogEntry> {
    // Always server-generated, never caller-supplied: BaseRepository's
    // mutation hook (see withTransaction() above) writes this value as
    // aggregate_id into federis_governance_audit_events / _outbox, both of
    // which type that column as a strict UUID — a prefixed or custom id
    // (e.g. "db_4821") would fail that insert (and did, before this fix),
    // so this ignores DatabaseRegisterRequest.databaseId even when set.
    const databaseId = this.generateId();
    const capabilities = {
      readOnly: true,
      supportsJoins: true,
      supportsAggregations: true,
      supportsTimeSeries: false,
      sourceKind: "primary",
      dataFreshness: "real_time",
      ...(request.capabilities ?? {})
    };

    const row = await this.withTransaction<CatalogRow>(
      request.tenantId,
      async (client) => {
        const result = await client.query<CatalogRow>(
          `INSERT INTO federis_database_catalog (
             database_id, tenant_id, display_name, database_type,
             host, port, database_name, username, ssl_mode, auth_source, credential_ref,
             environment, region, business_domains, description,
             capabilities, created_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           RETURNING *, database_id AS id`,
          [
            databaseId,
            request.tenantId,
            request.displayName,
            request.databaseType,
            request.connectionRef.host,
            request.connectionRef.port,
            request.connectionRef.databaseName,
            request.connectionRef.username,
            request.connectionRef.sslMode ?? null,
            request.connectionRef.authSource ?? null,
            request.credentialRef,
            request.environment,
            request.region,
            request.businessDomains,
            request.description,
            JSON.stringify(capabilities),
            request.createdBy ?? null
          ]
        );
        return result.rows[0]!;
      },
      request.createdBy
    );

    return toEntry(row);
  }

  async update(
    tenantId: string,
    databaseId: string,
    patch: DatabaseUpdateRequest,
    actorId?: string
  ): Promise<DatabaseCatalogEntry | undefined> {
    const sets: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    const push = (column: string, value: unknown) => {
      sets.push(`${column} = $${idx}`);
      values.push(value);
      idx += 1;
    };

    if (patch.displayName !== undefined) push("display_name", patch.displayName);
    if (patch.connectionRef !== undefined) {
      push("host", patch.connectionRef.host);
      push("port", patch.connectionRef.port);
      push("database_name", patch.connectionRef.databaseName);
      push("username", patch.connectionRef.username);
      push("ssl_mode", patch.connectionRef.sslMode ?? null);
      push("auth_source", patch.connectionRef.authSource ?? null);
    }
    if (patch.credentialRef !== undefined) push("credential_ref", patch.credentialRef);
    if (patch.environment !== undefined) push("environment", patch.environment);
    if (patch.region !== undefined) push("region", patch.region);
    if (patch.businessDomains !== undefined) push("business_domains", patch.businessDomains);
    if (patch.description !== undefined) push("description", patch.description);
    if (patch.status !== undefined) push("status", patch.status);
    if (patch.capabilities !== undefined) {
      push("capabilities", JSON.stringify(patch.capabilities));
    }

    if (sets.length === 0) {
      return this.getById(tenantId, databaseId);
    }

    sets.push(`row_version = row_version + 1`, `updated_at = NOW()`);
    values.push(tenantId, databaseId);

    const row = await this.withTransaction<CatalogRow | undefined>(
      tenantId,
      async (client) => {
        const result = await client.query<CatalogRow>(
          `UPDATE federis_database_catalog
             SET ${sets.join(", ")}
           WHERE tenant_id = $${idx} AND database_id = $${idx + 1}
           RETURNING *, database_id AS id`,
          values
        );
        return result.rows[0];
      },
      actorId
    );

    return row ? toEntry(row) : undefined;
  }

  async markSchemaSynced(
    tenantId: string,
    databaseId: string,
    outcome: "active" | "schema_sync_failed"
  ): Promise<void> {
    await this.withTransaction(tenantId, async (client) => {
      await client.query(
        `UPDATE federis_database_catalog
           SET status = $3,
               schema_version = schema_version + 1,
               last_schema_sync_at = NOW(),
               row_version = row_version + 1,
               updated_at = NOW()
         WHERE tenant_id = $1 AND database_id = $2`,
        [tenantId, databaseId, outcome]
      );
      return { id: databaseId };
    });
  }

  async recordHealthCheck(
    tenantId: string,
    databaseId: string,
    healthStatus: "healthy" | "degraded" | "unreachable"
  ): Promise<void> {
    await this.withTransaction(tenantId, async (client) => {
      await client.query(
        `UPDATE federis_database_catalog
           SET health_status = $3, last_health_check_at = NOW(), updated_at = NOW()
         WHERE tenant_id = $1 AND database_id = $2`,
        [tenantId, databaseId, healthStatus]
      );
      return { id: databaseId };
    });
  }

  async deactivate(tenantId: string, databaseId: string, actorId?: string): Promise<void> {
    await this.withTransaction(
      tenantId,
      async (client) => {
        await client.query(
          `UPDATE federis_database_catalog
             SET status = 'inactive', row_version = row_version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND database_id = $2`,
          [tenantId, databaseId]
        );
        return { id: databaseId };
      },
      actorId
    );
  }

  async getById(tenantId: string, databaseId: string): Promise<DatabaseCatalogEntry | undefined> {
    const result = await this.readQuery<CatalogRow>(
      tenantId,
      `SELECT *, database_id AS id FROM federis_database_catalog WHERE tenant_id = $1 AND database_id = $2`,
      [tenantId, databaseId]
    );
    return result.rows[0] ? toEntry(result.rows[0]) : undefined;
  }

  async list(
    tenantId: string,
    filters: { status?: string; environment?: string; region?: string; businessDomain?: string } = {}
  ): Promise<DatabaseCatalogEntry[]> {
    const conditions = ["tenant_id = $1"];
    const values: unknown[] = [tenantId];
    let idx = 2;

    if (filters.status) {
      conditions.push(`status = $${idx}`);
      values.push(filters.status);
      idx += 1;
    }
    if (filters.environment) {
      conditions.push(`environment = $${idx}`);
      values.push(filters.environment);
      idx += 1;
    }
    if (filters.region) {
      conditions.push(`region = $${idx}`);
      values.push(filters.region);
      idx += 1;
    }
    if (filters.businessDomain) {
      conditions.push(`$${idx} = ANY(business_domains)`);
      values.push(filters.businessDomain);
      idx += 1;
    }

    const result = await this.readQuery<CatalogRow>(
      tenantId,
      `SELECT *, database_id AS id FROM federis_database_catalog WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC`,
      values
    );
    return result.rows.map(toEntry);
  }
}
