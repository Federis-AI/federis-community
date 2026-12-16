import { z } from "zod/v3";

// Multi-source AI query architecture: Database Catalog, Schema Catalog,
// Query Router/Planner, Discovery, and structured-query generation/
// validation/execution contracts. Postgres and MongoDB are the two
// supported database_type values in this phase — the shapes below are
// dialect-agnostic where possible (StructuredQuerySpecSchema branches per
// dialect) so a third dialect is an additive union member, not a rewrite.

export const DatabaseTypeSchema = z.enum(["postgres", "mongodb"]);
export type DatabaseType = z.infer<typeof DatabaseTypeSchema>;

export const DatabaseEnvironmentSchema = z.enum([
  "production",
  "staging",
  "development",
  "sandbox"
]);
export type DatabaseEnvironment = z.infer<typeof DatabaseEnvironmentSchema>;

export const DatabaseStatusSchema = z.enum([
  "pending_schema_sync",
  "active",
  "inactive",
  "schema_sync_failed",
  "unhealthy",
  "deprecated"
]);
export type DatabaseStatus = z.infer<typeof DatabaseStatusSchema>;

export const DatabaseHealthStatusSchema = z.enum([
  "healthy",
  "degraded",
  "unreachable",
  "unknown"
]);
export type DatabaseHealthStatus = z.infer<typeof DatabaseHealthStatusSchema>;

export const DatabaseCapabilitiesSchema = z.object({
  readOnly: z.boolean().default(true),
  supportsJoins: z.boolean().default(true),
  supportsAggregations: z.boolean().default(true),
  supportsTimeSeries: z.boolean().default(false),
  sourceKind: z.enum(["primary", "replica", "warehouse", "archive"]).default("primary"),
  dataFreshness: z
    .enum(["real_time", "near_real_time", "batch", "snapshot"])
    .default("real_time")
});
export type DatabaseCapabilities = z.infer<typeof DatabaseCapabilitiesSchema>;

export const DatabaseConnectionRefSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().positive(),
  databaseName: z.string().min(1),
  // The read-only role name to authenticate as. Not a secret — only the
  // password (resolved separately via credentialRef at execution time) is.
  username: z.string().min(1),
  sslMode: z.string().optional(),
  // MongoDB only: the database the credential's user was created in, when
  // different from databaseName (e.g. an admin-created platform user
  // authenticates against "admin" while querying another database).
  // Ignored for postgres.
  authSource: z.string().optional()
});
export type DatabaseConnectionRef = z.infer<typeof DatabaseConnectionRefSchema>;

export const DatabaseCatalogEntrySchema = z.object({
  databaseId: z.string().min(1),
  tenantId: z.string().min(1),
  displayName: z.string().min(1),
  databaseType: DatabaseTypeSchema,
  connectionRef: DatabaseConnectionRefSchema,
  // Opaque reference resolved by DatabaseCredentialResolver at execution
  // time — never a raw secret. See migration 0102's column comment.
  credentialRef: z.string().min(1),
  environment: DatabaseEnvironmentSchema.default("production"),
  region: z.string().min(1),
  businessDomains: z.array(z.string()).default([]),
  description: z.string().default(""),
  status: DatabaseStatusSchema.default("pending_schema_sync"),
  capabilities: DatabaseCapabilitiesSchema,
  schemaVersion: z.number().int().nonnegative().default(0),
  lastSchemaSyncAt: z.string().datetime().optional(),
  lastHealthCheckAt: z.string().datetime().optional(),
  healthStatus: DatabaseHealthStatusSchema.default("unknown"),
  rowVersion: z.number().int().positive().default(1),
  createdBy: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type DatabaseCatalogEntry = z.infer<typeof DatabaseCatalogEntrySchema>;

export const DatabaseRegisterRequestSchema = z.object({
  // No caller-supplied id: DatabaseCatalogService always generates a fresh
  // UUID (federis_governance_audit_events.aggregate_id, written by every
  // BaseRepository mutation, is a strict UUID column).
  tenantId: z.string().min(1),
  displayName: z.string().min(1),
  databaseType: DatabaseTypeSchema,
  connectionRef: DatabaseConnectionRefSchema,
  credentialRef: z.string().min(1),
  environment: DatabaseEnvironmentSchema.default("production"),
  region: z.string().min(1),
  businessDomains: z.array(z.string()).default([]),
  description: z.string().default(""),
  capabilities: DatabaseCapabilitiesSchema.partial().optional(),
  createdBy: z.string().optional()
});
export type DatabaseRegisterRequest = z.infer<typeof DatabaseRegisterRequestSchema>;

export const DatabaseUpdateRequestSchema = z.object({
  displayName: z.string().min(1).optional(),
  connectionRef: DatabaseConnectionRefSchema.optional(),
  credentialRef: z.string().min(1).optional(),
  environment: DatabaseEnvironmentSchema.optional(),
  region: z.string().min(1).optional(),
  businessDomains: z.array(z.string()).optional(),
  description: z.string().optional(),
  status: DatabaseStatusSchema.optional(),
  capabilities: DatabaseCapabilitiesSchema.partial().optional()
});
export type DatabaseUpdateRequest = z.infer<typeof DatabaseUpdateRequestSchema>;

// --- Schema Catalog (spec section 6) ---------------------------------------

export const CatalogedColumnSchema = z.object({
  columnName: z.string().min(1),
  dataType: z.string().min(1),
  description: z.string().default(""),
  isNullable: z.boolean().default(true),
  isPrimaryKey: z.boolean().default(false),
  // true when this column's existence/type was inferred from document
  // sampling (MongoDB) rather than read from an authoritative schema
  // catalog (Postgres information_schema).
  inferred: z.boolean().default(false)
});
export type CatalogedColumn = z.infer<typeof CatalogedColumnSchema>;

export const CatalogedRelationshipSchema = z.object({
  id: z.string().min(1),
  fromTable: z.string().min(1),
  targetSchema: z.string().optional(),
  targetTable: z.string().min(1),
  relationshipType: z.enum(["one_to_one", "one_to_many", "many_to_one", "many_to_many"]),
  joinCondition: z.string().min(1)
});
export type CatalogedRelationship = z.infer<typeof CatalogedRelationshipSchema>;

export const CatalogedTableSchema = z.object({
  tableName: z.string().min(1),
  description: z.string().default(""),
  rowCountEstimate: z.number().int().nonnegative().optional(),
  columns: z.array(CatalogedColumnSchema),
  relationships: z.array(CatalogedRelationshipSchema).default([])
});
export type CatalogedTable = z.infer<typeof CatalogedTableSchema>;

// schemaName is a real Postgres schema name (e.g. "public", "sales") or the
// literal "default" for MongoDB, which has no schema namespace.
export const CatalogedSchemaSchema = z.object({
  schemaName: z.string().min(1),
  tables: z.array(CatalogedTableSchema)
});
export type CatalogedSchema = z.infer<typeof CatalogedSchemaSchema>;

// --- Query Router / Planner (spec section 4) --------------------------------

export const QueryRouteSchema = z.enum([
  "DOCUMENT",
  "DATABASE",
  "HYBRID",
  "API",
  "CLARIFICATION_REQUIRED",
  "UNSUPPORTED"
]);
export type QueryRoute = z.infer<typeof QueryRouteSchema>;

export const QueryTimeRangeSchema = z.object({
  type: z.enum(["relative", "absolute", "none"]),
  value: z.string().optional(),
  start: z.string().optional(),
  end: z.string().optional()
});

export const QueryPlanRequirementsSchema = z.object({
  domains: z.array(z.string()).default([]),
  entities: z.array(z.string()).default([]),
  metrics: z.array(z.string()).default([]),
  dimensions: z.array(z.string()).default([]),
  filters: z.record(z.string(), z.unknown()).default({}),
  timeRange: QueryTimeRangeSchema.optional(),
  requiresExactData: z.boolean().default(false),
  requiresCurrentData: z.boolean().default(false)
});
export type QueryPlanRequirements = z.infer<typeof QueryPlanRequirementsSchema>;

export const QuerySourceRequirementSchema = z.object({
  type: z.enum(["structured_database", "document", "api"]),
  domain: z.string().optional(),
  purpose: z.string().default("")
});
export type QuerySourceRequirement = z.infer<typeof QuerySourceRequirementSchema>;

export const QueryPlanConstraintsSchema = z.object({
  readOnly: z.boolean().default(true),
  maxRows: z.number().int().positive().default(1000)
});

export const QueryAmbiguitySchema = z.object({
  isAmbiguous: z.boolean().default(false),
  clarifyingQuestion: z.string().optional(),
  candidateInterpretations: z.array(z.string()).default([])
});

export const QueryPlanSchema = z.object({
  route: QueryRouteSchema,
  confidence: z.number().min(0).max(1),
  userIntent: z.string(),
  requirements: QueryPlanRequirementsSchema,
  sourceRequirements: z.array(QuerySourceRequirementSchema).default([]),
  constraints: QueryPlanConstraintsSchema,
  ambiguity: QueryAmbiguitySchema.optional(),
  // A database, table, or explicit source name the user named directly in
  // the question (e.g. "in the sales database") — when set, the Discovery
  // Service must weight/require this match rather than rely on semantic
  // score alone (spec section 9.3).
  explicitDatabaseMention: z.string().optional(),
  reasoning: z.array(z.string()).default([])
});
export type QueryPlan = z.infer<typeof QueryPlanSchema>;

export const CandidateDatabaseSchema = z.object({
  databaseId: z.string(),
  score: z.number(),
  reasons: z.array(z.string())
});
export type CandidateDatabase = z.infer<typeof CandidateDatabaseSchema>;

// --- Structured query generation / validation / execution -------------------

// The generated query is dialect-typed rather than a bare string: Postgres
// gets parameterized SQL, MongoDB gets a constrained operation + filter
// object (never a free-form shell/JS string — see query-validation.ts for
// why $where/$function/mapReduce are rejected outright).
export const StructuredQuerySpecSchema = z.discriminatedUnion("dialect", [
  z.object({
    dialect: z.literal("postgres"),
    sql: z.string().min(1),
    parameters: z.array(z.unknown()).default([])
  }),
  z.object({
    dialect: z.literal("mongodb"),
    collection: z.string().min(1),
    operation: z.enum(["find", "aggregate", "count"]),
    filter: z.record(z.string(), z.unknown()).default({}),
    projection: z.record(z.string(), z.union([z.literal(0), z.literal(1)])).optional(),
    sort: z.record(z.string(), z.union([z.literal(1), z.literal(-1)])).optional(),
    limit: z.number().int().positive().optional(),
    pipeline: z.array(z.record(z.string(), z.unknown())).optional()
  })
]);
export type StructuredQuerySpec = z.infer<typeof StructuredQuerySpecSchema>;

export const QueryValidationResultSchema = z.object({
  valid: z.boolean(),
  reasons: z.array(z.string()).default([]),
  normalizedQuery: StructuredQuerySpecSchema.optional()
});
export type QueryValidationResult = z.infer<typeof QueryValidationResultSchema>;

export const QueryTraceSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  tenantId: z.string(),
  userId: z.string().optional(),
  question: z.string(),
  route: QueryRouteSchema,
  routeConfidence: z.number().optional(),
  sourceRequirements: z.array(QuerySourceRequirementSchema).default([]),
  candidateDatabases: z.array(CandidateDatabaseSchema).default([]),
  selectedDatabaseId: z.string().optional(),
  generatedQuery: StructuredQuerySpecSchema.optional(),
  validationResult: QueryValidationResultSchema.optional(),
  executionDurationMs: z.number().optional(),
  rowsReturned: z.number().optional(),
  error: z.string().optional(),
  createdAt: z.string().datetime()
});
export type QueryTrace = z.infer<typeof QueryTraceSchema>;
