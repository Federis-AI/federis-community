import type {
  CandidateDatabase,
  CatalogedSchema,
  DatabaseCatalogEntry,
  DatabaseType,
  QueryPlan,
  QueryValidationResult,
  StructuredQuerySpec
} from "@federis/contracts";

// Resolves a DatabaseCatalogEntry.credentialRef (an opaque string, never a
// raw secret at rest) into the actual value needed to open a connection.
// The default EnvDatabaseCredentialResolver expects `env:VAR_NAME` and reads
// process.env — swap in a real secrets-manager-backed implementation for
// production multi-tenant deployments without touching any caller.
export interface DatabaseCredentialResolver {
  resolve(credentialRef: string): Promise<string>;
}

// One dialect adapter implements schema introspection, query validation and
// query execution for one DatabaseType. Adding a third dialect means adding
// one adapter, not touching the router/discovery/generation services.
export interface SchemaIntrospector {
  readonly databaseType: DatabaseType;
  introspect(input: {
    databaseId: string;
    connectionString: string;
    // MongoDB has no catalog to read — introspection samples up to this
    // many documents per collection to infer field names/types.
    sampleSize?: number;
  }): Promise<CatalogedSchema[]>;
}

export interface QueryExecutor {
  readonly databaseType: DatabaseType;
  execute(input: {
    databaseId: string;
    connectionString: string;
    query: StructuredQuerySpec;
    timeoutMs: number;
    maxRows: number;
  }): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number; truncated: boolean }>;
  healthCheck(connectionString: string, timeoutMs: number): Promise<{ healthy: boolean; latencyMs: number; message?: string }>;
}

export interface QueryGenerationInput {
  question: string;
  dialect: DatabaseType;
  databaseId: string;
  schema: CatalogedSchema[];
  requesterUserId?: string;
  requestedModel: string;
  targetRegion: string;
  maxRows: number;
  /** Today's date for relative time ("last month") — defaults to now. */
  today?: Date;
  /** The rejected query and why, when asking for a corrected one. */
  previousAttempt?: { query?: StructuredQuerySpec; error: string };
}

export interface QueryGenerationResult {
  ok: boolean;
  query?: StructuredQuerySpec;
  reasoning?: string[];
  error?: string;
}

export interface DiscoveryContext {
  tenantId: string;
  allowedRegions: string[];
  requesterRoles: string[];
  requesterDepartment?: string;
}

export type { CandidateDatabase, DatabaseCatalogEntry, QueryPlan, QueryValidationResult, StructuredQuerySpec };
