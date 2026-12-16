import type {
  CatalogedSchema,
  DatabaseCatalogEntry,
  DatabaseRegisterRequest,
  DatabaseUpdateRequest
} from "@federis/contracts";
import type { DatabaseCatalogRepository } from "./database-catalog-repository.js";
import type { SchemaCatalogRepository } from "./schema-catalog-repository.js";
import type { DatabaseCredentialResolver, QueryExecutor, SchemaIntrospector } from "./types.js";

// The catalog row's connectionRef.username is not secret (it's a read-only
// role name); only the password is, and it comes exclusively from
// credentialResolver.resolve(entry.credentialRef) at call time — this
// function never reads process.env or any store directly.
const buildConnectionString = (
  entry: Pick<DatabaseCatalogEntry, "databaseType" | "connectionRef">,
  password: string
): string => {
  const { host, port, databaseName, username, sslMode, authSource } = entry.connectionRef;
  const auth = `${encodeURIComponent(username)}:${encodeURIComponent(password)}`;

  if (entry.databaseType === "postgres") {
    const ssl = sslMode ? `?sslmode=${encodeURIComponent(sslMode)}` : "";
    return `postgresql://${auth}@${host}:${port}/${encodeURIComponent(databaseName)}${ssl}`;
  }
  const mongoParams = new URLSearchParams();
  if (authSource) mongoParams.set("authSource", authSource);
  if (sslMode === "require") mongoParams.set("tls", "true");
  const query = mongoParams.size > 0 ? `?${mongoParams.toString()}` : "";
  return `mongodb://${auth}@${host}:${port}/${encodeURIComponent(databaseName)}${query}`;
};

export type CatalogChangeEvent =
  | { type: "registered" | "updated" | "schema_synced"; entry: DatabaseCatalogEntry; schema?: CatalogedSchema[] }
  | { type: "deactivated"; databaseId: string; tenantId: string };

export class DatabaseCatalogService {
  private readonly introspectors: Map<string, SchemaIntrospector>;
  private readonly executors: Map<string, QueryExecutor>;
  private onChange?: (event: CatalogChangeEvent) => void | Promise<void>;

  constructor(
    private readonly catalogRepository: DatabaseCatalogRepository,
    private readonly schemaRepository: SchemaCatalogRepository,
    private readonly credentialResolver: DatabaseCredentialResolver,
    introspectors: SchemaIntrospector[],
    executors: QueryExecutor[]
  ) {
    this.introspectors = new Map(introspectors.map((i) => [i.databaseType, i]));
    this.executors = new Map(executors.map((e) => [e.databaseType, e]));
  }

  // Wired by platform.ts to keep the OpenSearch/Milvus database-catalog
  // indexes in sync with the control-plane row (spec section 8.3) — kept
  // as a single optional callback rather than a hard dependency so this
  // service has no import-time coupling to the search/vector infra.
  setOnChange(handler: (event: CatalogChangeEvent) => void | Promise<void>): void {
    this.onChange = handler;
  }

  async register(request: DatabaseRegisterRequest): Promise<DatabaseCatalogEntry> {
    const entry = await this.catalogRepository.register(request);
    await this.onChange?.({ type: "registered", entry });

    // Kick off the first schema sync inline — a freshly registered database
    // is useless to Discovery/SQL-generation until its schema is known, so
    // "register" intentionally does not return "pending" without also
    // trying once (spec section 5.3 auto-sync-on-connect).
    await this.syncSchema(request.tenantId, entry.databaseId).catch(() => undefined);
    return (await this.catalogRepository.getById(request.tenantId, entry.databaseId)) ?? entry;
  }

  async update(
    tenantId: string,
    databaseId: string,
    patch: DatabaseUpdateRequest,
    actorId?: string
  ): Promise<DatabaseCatalogEntry | undefined> {
    const entry = await this.catalogRepository.update(tenantId, databaseId, patch, actorId);
    if (entry) await this.onChange?.({ type: "updated", entry });
    return entry;
  }

  async deactivate(tenantId: string, databaseId: string, actorId?: string): Promise<void> {
    await this.catalogRepository.deactivate(tenantId, databaseId, actorId);
    await this.onChange?.({ type: "deactivated", databaseId, tenantId });
  }

  async syncSchema(tenantId: string, databaseId: string): Promise<{ ok: boolean; error?: string }> {
    const entry = await this.catalogRepository.getById(tenantId, databaseId);
    if (!entry) return { ok: false, error: "database not found" };

    const introspector = this.introspectors.get(entry.databaseType);
    if (!introspector) {
      await this.catalogRepository.markSchemaSynced(tenantId, databaseId, "schema_sync_failed");
      return { ok: false, error: `no schema introspector registered for ${entry.databaseType}` };
    }

    try {
      const password = await this.credentialResolver.resolve(entry.credentialRef);
      const connectionString = buildConnectionString(entry, password);
      const schema = await introspector.introspect({ databaseId, connectionString });
      await this.schemaRepository.replaceSchema(tenantId, databaseId, schema);
      await this.catalogRepository.markSchemaSynced(tenantId, databaseId, "active");
      const updated = await this.catalogRepository.getById(tenantId, databaseId);
      if (updated) await this.onChange?.({ type: "schema_synced", entry: updated, schema });
      return { ok: true };
    } catch (error) {
      await this.catalogRepository.markSchemaSynced(tenantId, databaseId, "schema_sync_failed");
      return { ok: false, error: error instanceof Error ? error.message : "schema sync failed" };
    }
  }

  async checkHealth(tenantId: string, databaseId: string): Promise<{ healthy: boolean; latencyMs: number; message?: string }> {
    const entry = await this.catalogRepository.getById(tenantId, databaseId);
    if (!entry) return { healthy: false, latencyMs: 0, message: "database not found" };

    const executor = this.executors.get(entry.databaseType);
    if (!executor) return { healthy: false, latencyMs: 0, message: `no executor for ${entry.databaseType}` };

    try {
      const password = await this.credentialResolver.resolve(entry.credentialRef);
      const connectionString = buildConnectionString(entry, password);
      const result = await executor.healthCheck(connectionString, 5_000);
      await this.catalogRepository.recordHealthCheck(
        tenantId,
        databaseId,
        result.healthy ? "healthy" : "unreachable"
      );
      return result;
    } catch (error) {
      await this.catalogRepository.recordHealthCheck(tenantId, databaseId, "unreachable");
      return { healthy: false, latencyMs: 0, message: error instanceof Error ? error.message : "health check failed" };
    }
  }

  async get(tenantId: string, databaseId: string): Promise<DatabaseCatalogEntry | undefined> {
    return this.catalogRepository.getById(tenantId, databaseId);
  }

  async list(
    tenantId: string,
    filters?: { status?: string; environment?: string; region?: string; businessDomain?: string }
  ): Promise<DatabaseCatalogEntry[]> {
    return this.catalogRepository.list(tenantId, filters);
  }

  resolveConnectionString(entry: DatabaseCatalogEntry, password: string): string {
    return buildConnectionString(entry, password);
  }
}

export { buildConnectionString };
