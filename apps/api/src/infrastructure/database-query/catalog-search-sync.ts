import type { CatalogedSchema, DatabaseCatalogEntry, DocumentRecord, Region } from "@federis/contracts";
import type { RetrievalProvider } from "../../domain/ports.js";
import type { CatalogChangeEvent } from "./database-catalog-service.js";

const KNOWN_REGIONS: readonly Region[] = ["IN", "US", "EU", "GLOBAL"];

const toRegion = (region: string): Region =>
  (KNOWN_REGIONS as readonly string[]).includes(region) ? (region as Region) : "GLOBAL";

const buildBody = (entry: DatabaseCatalogEntry, schema?: CatalogedSchema[]): string => {
  const tableNames = (schema ?? []).flatMap((s) => s.tables.map((t) => `${s.schemaName}.${t.tableName}`));
  return [
    entry.description,
    `Database type: ${entry.databaseType}`,
    `Environment: ${entry.environment}, region: ${entry.region}`,
    `Business domains: ${entry.businessDomains.join(", ")}`,
    tableNames.length > 0 ? `Tables: ${tableNames.join(", ")}` : ""
  ]
    .filter(Boolean)
    .join("\n");
};

// Keeps the OpenSearch/Milvus database-catalog indexes consistent with the
// control-plane row on every register/update/schema-sync/deactivate (spec
// section 8.3). document.id is always the literal databaseId — see
// DiscoveryService.searchProvider(), which depends on that to map a search
// hit straight back to a catalog entry with no separate lookup table.
export const buildCatalogDocument = (
  entry: DatabaseCatalogEntry,
  schema?: CatalogedSchema[]
): DocumentRecord => ({
  id: entry.databaseId,
  // Set identically to `id` — this is a single-document-per-database index
  // (no chunking), so deleteBySourceId(databaseId) on deactivation removes
  // exactly this one record.
  sourceId: entry.databaseId,
  tenantId: entry.tenantId,
  title: `${entry.displayName} (${entry.databaseType})`,
  body: buildBody(entry, schema),
  region: toRegion(entry.region),
  classification: "CONFIDENTIAL",
  sourceType: "STRUCTURED_DATABASE",
  createdAt: entry.createdAt,
  tags: ["database-catalog", entry.databaseType, entry.environment, ...entry.businessDomains],
  reliabilityScore: entry.status === "active" ? 0.95 : 0.5
});

export const wireDatabaseCatalogSearchSync = (
  onChange: (handler: (event: CatalogChangeEvent) => void | Promise<void>) => void,
  providers: Array<RetrievalProvider | undefined>
): void => {
  onChange(async (event) => {
    const targets = providers.filter((p): p is RetrievalProvider => Boolean(p));
    if (targets.length === 0) return;

    if (event.type === "deactivated") {
      await Promise.allSettled(
        targets.map((provider) => provider.deleteBySourceId?.(event.databaseId) ?? Promise.resolve())
      );
      return;
    }

    const document = buildCatalogDocument(event.entry, event.schema);
    await Promise.allSettled(targets.map((provider) => provider.upsertDocuments([document])));
  });
};
