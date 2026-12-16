import type { DatabaseCatalogEntry, DatabaseType, DataConnector } from "@federis/contracts";
import type { DatabaseCatalogService } from "./database-catalog-service.js";
import type { SchemaCatalogRepository } from "./schema-catalog-repository.js";
import { connectorCredentialRef, connectorIdFromCredentialRef } from "./credential-resolver.js";

// A relational Data Connector (core banking / data warehouse on Postgres or
// MongoDB) is also a live-queryable database: once a checker approves it,
// its database is registered in the database catalog, its schema is
// introspected, and chat questions about that data are answered by the
// conversation's model writing a read-only query against the schema
// (database-query-retrieval-provider.ts). The connector stays the single
// record an admin manages — the catalog entry is derived from it, uses its
// stored credentials ("connector:<id>"), and is deactivated when the
// connector is rejected or deleted. Copying rows into the knowledge index
// with a sync query remains available but is optional.

const QUERYABLE_CONNECTOR_TYPES = new Set(["core_banking", "data_warehouse"]);

const text = (config: Record<string, unknown>, key: string): string | undefined => {
  const value = config[key];
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number") return String(value);
  return undefined;
};

export type ConnectorDatabase = {
  databaseType: DatabaseType;
  host: string;
  port: number;
  databaseName: string;
  username: string;
  sslMode?: string;
  authSource?: string;
};

/**
 * A standard database address (postgresql://user:pass@host:5432/db or
 * mongodb://user:pass@host:27017/db) given instead of separate fields.
 * mongodb+srv:// resolves its hosts through DNS and can't be expressed as a
 * single host/port, so it isn't parsed.
 */
const parseConnectionString = (config: Record<string, unknown>): Record<string, unknown> | undefined => {
  const raw = text(config, "connectionString") ?? (/^[a-z+]+:\/\//iu.test(text(config, "host") ?? "") ? text(config, "host") : undefined);
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const protocol = url.protocol.replace(/:$/u, "");
  if (protocol !== "postgres" && protocol !== "postgresql" && protocol !== "mongodb") return undefined;
  const database = decodeURIComponent(url.pathname.replace(/^\//u, "")) || text(config, "database");
  return {
    ...(protocol === "mongodb" ? { dbEngine: "mongodb" } : {}),
    host: url.hostname,
    ...(url.port ? { port: Number(url.port) } : {}),
    ...(database ? { database } : {}),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(url.searchParams.get("authSource") ? { authSource: url.searchParams.get("authSource") } : {}),
    ...(["require", "true"].includes((url.searchParams.get("sslmode") ?? url.searchParams.get("tls") ?? url.searchParams.get("ssl") ?? "").toLowerCase())
      ? { ssl: true }
      : {})
  };
};

/** A connector's connection fields, with a database address unpacked into them. */
const connectionConfig = (connector: DataConnector): Record<string, unknown> => {
  const config = connector.config ?? {};
  const parsed = parseConnectionString(config);
  return parsed ? { ...config, ...parsed } : config;
};

/** The password a database connector authenticates with ("" when none). */
export const connectorPassword = (connector: DataConnector): string => {
  const password = connectionConfig(connector).password;
  return typeof password === "string" ? password : "";
};

/** The database a connector points at, when it is one the catalog can query live. */
export const connectorDatabase = (connector: DataConnector): ConnectorDatabase | undefined => {
  const config = connectionConfig(connector);
  const isDatabaseAddress = parseConnectionString(connector.config ?? {}) !== undefined;
  if (!QUERYABLE_CONNECTOR_TYPES.has(connector.type) && !isDatabaseAddress) return undefined;
  const databaseType: DatabaseType = text(config, "dbEngine") === "mongodb" ? "mongodb" : "postgres";
  const host = text(config, "host");
  const databaseName = text(config, "database");
  const username = text(config, "username");
  if (!host || !databaseName || !username) return undefined;
  const port = Number(config.port ?? (databaseType === "mongodb" ? 27017 : 5432)) || (databaseType === "mongodb" ? 27017 : 5432);
  const ssl = config.ssl === true || text(config, "ssl") === "true" || text(config, "sslMode") === "require";
  const authSource = text(config, "authSource");
  return {
    databaseType,
    host,
    port,
    databaseName,
    username,
    ...(ssl ? { sslMode: "require" } : {}),
    ...(databaseType === "mongodb" && authSource ? { authSource } : {})
  };
};

export type ConnectorScope = { department?: string; workspace?: string; dataDomain?: string };

export const connectorScope = (connector: DataConnector): ConnectorScope => ({
  ...(connector.department ? { department: connector.department } : {}),
  ...(connector.workspace ? { workspace: connector.workspace } : {}),
  ...(connector.dataDomain ? { dataDomain: connector.dataDomain } : {})
});

export const findConnectorCatalogEntry = async (
  catalog: DatabaseCatalogService,
  connector: DataConnector
): Promise<DatabaseCatalogEntry | undefined> => {
  const ref = connectorCredentialRef(connector.id);
  return (await catalog.list(connector.tenant)).find((entry) => entry.credentialRef === ref);
};

export type ConnectorLinkResult =
  | { linked: true; databaseId: string; schemaSynced: boolean; error?: string }
  | { linked: false; reason: string };

/**
 * Registers (or refreshes) the connector's database in the catalog and syncs
 * its schema. Safe to call repeatedly — an existing entry is updated and
 * reactivated rather than duplicated.
 */
export const linkConnectorToCatalog = async (
  catalog: DatabaseCatalogService,
  connector: DataConnector,
  options: { region: string; actorId?: string }
): Promise<ConnectorLinkResult> => {
  const database = connectorDatabase(connector);
  if (!database) {
    return { linked: false, reason: "Not a Postgres or MongoDB database connector with host, database and username." };
  }
  const connectionRef = {
    host: database.host,
    port: database.port,
    databaseName: database.databaseName,
    username: database.username,
    ...(database.sslMode ? { sslMode: database.sslMode } : {}),
    ...(database.authSource ? { authSource: database.authSource } : {})
  };
  const businessDomains = connector.dataDomain ? [connector.dataDomain] : [];
  const description = connector.purpose ?? "";

  const existing = await findConnectorCatalogEntry(catalog, connector);
  let databaseId: string;
  if (existing) {
    databaseId = existing.databaseId;
    await catalog.update(
      connector.tenant,
      databaseId,
      {
        displayName: connector.name,
        connectionRef,
        businessDomains,
        description,
        region: options.region,
        status: "pending_schema_sync"
      },
      options.actorId
    );
  } else {
    const entry = await catalog.register({
      tenantId: connector.tenant,
      displayName: connector.name,
      databaseType: database.databaseType,
      connectionRef,
      credentialRef: connectorCredentialRef(connector.id),
      environment: "production",
      region: options.region,
      businessDomains,
      description,
      ...(options.actorId ? { createdBy: options.actorId } : {})
    });
    if (entry.status === "active") return { linked: true, databaseId: entry.databaseId, schemaSynced: true };
    databaseId = entry.databaseId;
  }
  const sync = await catalog.syncSchema(connector.tenant, databaseId);
  return { linked: true, databaseId, schemaSynced: sync.ok, ...(sync.error ? { error: sync.error } : {}) };
};

/** Stops live querying of a rejected or deleted connector's database. */
export const unlinkConnectorFromCatalog = async (
  catalog: DatabaseCatalogService,
  connector: DataConnector,
  actorId?: string
): Promise<boolean> => {
  const existing = await findConnectorCatalogEntry(catalog, connector);
  if (!existing || existing.status === "inactive") return false;
  await catalog.deactivate(connector.tenant, existing.databaseId, actorId);
  return true;
};

export type ConnectorSchemaSummary = {
  linked: boolean;
  databaseId?: string;
  status?: DatabaseCatalogEntry["status"];
  lastSchemaSyncAt?: string;
  tables: Array<{ schemaName: string; tableName: string; rowCountEstimate?: number | null }>;
};

export const connectorSchemaSummary = async (
  catalog: DatabaseCatalogService,
  schemas: SchemaCatalogRepository,
  connector: DataConnector
): Promise<ConnectorSchemaSummary> => {
  const entry = await findConnectorCatalogEntry(catalog, connector);
  if (!entry) return { linked: false, tables: [] };
  const tables = await schemas.listTables(connector.tenant, entry.databaseId);
  return {
    linked: entry.status !== "inactive",
    databaseId: entry.databaseId,
    status: entry.status,
    ...(entry.lastSchemaSyncAt ? { lastSchemaSyncAt: entry.lastSchemaSyncAt } : {}),
    tables: tables.map((table) => ({
      schemaName: table.schemaName,
      tableName: table.tableName,
      rowCountEstimate: (table as { rowCountEstimate?: number | null }).rowCountEstimate ?? null
    }))
  };
};

export { connectorIdFromCredentialRef };
