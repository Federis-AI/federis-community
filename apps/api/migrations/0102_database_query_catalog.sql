-- Multi-source AI query architecture, phase 2: control-plane Database Catalog
-- and Schema Catalog (spec sections 5 and 6). Authoritative metadata for
-- externally connected databases (Postgres and MongoDB in this phase) that
-- the Query Router / Discovery Service / SQL(or Mongo-query) generation and
-- execution pipeline reads from. No credentials or connection secrets are
-- stored here — credential_ref is an opaque reference resolved at execution
-- time by DatabaseCredentialResolver (infrastructure/database-query/
-- credential-resolver.ts), never a raw secret.

CREATE TABLE IF NOT EXISTS federis_database_catalog (
  database_id           TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  display_name          TEXT NOT NULL,
  database_type         TEXT NOT NULL CHECK (database_type IN ('postgres', 'mongodb')),
  host                  TEXT NOT NULL,
  port                  INTEGER NOT NULL,
  database_name         TEXT NOT NULL,
  username              TEXT NOT NULL,
  ssl_mode              TEXT,
  auth_source           TEXT,
  credential_ref        TEXT NOT NULL,
  environment           TEXT NOT NULL DEFAULT 'production'
                          CHECK (environment IN ('production', 'staging', 'development', 'sandbox')),
  region                TEXT NOT NULL,
  business_domains      TEXT[] NOT NULL DEFAULT '{}',
  description           TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'pending_schema_sync'
                          CHECK (status IN ('pending_schema_sync', 'active', 'inactive', 'schema_sync_failed', 'unhealthy', 'deprecated')),
  capabilities           JSONB NOT NULL DEFAULT '{}'::jsonb,
  schema_version         INTEGER NOT NULL DEFAULT 0,
  last_schema_sync_at    TIMESTAMPTZ,
  last_health_check_at   TIMESTAMPTZ,
  health_status          TEXT NOT NULL DEFAULT 'unknown'
                          CHECK (health_status IN ('healthy', 'degraded', 'unreachable', 'unknown')),
  row_version            INTEGER NOT NULL DEFAULT 1,
  created_by             TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_database_catalog_tenant ON federis_database_catalog(tenant_id);
CREATE INDEX IF NOT EXISTS idx_database_catalog_domains ON federis_database_catalog USING GIN (business_domains);
CREATE INDEX IF NOT EXISTS idx_database_catalog_status ON federis_database_catalog(tenant_id, status);

ALTER TABLE federis_database_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_database_catalog FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS database_catalog_tenant_policy ON federis_database_catalog;
CREATE POLICY database_catalog_tenant_policy
  ON federis_database_catalog
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_database_catalog IS
  'Control-plane registry of every connected database the Discovery Service / SQL(or Mongo-query) execution pipeline may target. Authoritative for metadata and access scoping — never the vector/search index.';
COMMENT ON COLUMN federis_database_catalog.credential_ref IS
  'Opaque reference (e.g. env:FEDERIS_DB_<id>_PASSWORD) resolved by DatabaseCredentialResolver at execution time. Never a raw secret.';
COMMENT ON COLUMN federis_database_catalog.capabilities IS
  'DatabaseCapabilities contract: readOnly, supportsJoins, supportsAggregations, supportsTimeSeries, sourceKind (primary|replica|warehouse|archive), dataFreshness.';


-- Schema Catalog: normalized Database -> Schema -> Table -> Column ->
-- Relationships (spec section 6). For MongoDB, schema_name is always
-- 'default' (Mongo has no schema namespace) and columns rows carry
-- inferred=true when derived from document sampling rather than a real
-- information_schema.

CREATE TABLE IF NOT EXISTS federis_database_schemas (
  id            TEXT PRIMARY KEY,
  database_id   TEXT NOT NULL REFERENCES federis_database_catalog(database_id) ON DELETE CASCADE,
  tenant_id     TEXT NOT NULL,
  schema_name   TEXT NOT NULL,
  synced_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (database_id, schema_name)
);
CREATE INDEX IF NOT EXISTS idx_database_schemas_tenant ON federis_database_schemas(tenant_id);
ALTER TABLE federis_database_schemas ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_database_schemas FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS database_schemas_tenant_policy ON federis_database_schemas;
CREATE POLICY database_schemas_tenant_policy
  ON federis_database_schemas
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

CREATE TABLE IF NOT EXISTS federis_database_tables (
  id                  TEXT PRIMARY KEY,
  database_id         TEXT NOT NULL REFERENCES federis_database_catalog(database_id) ON DELETE CASCADE,
  tenant_id           TEXT NOT NULL,
  schema_name         TEXT NOT NULL,
  table_name          TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  row_count_estimate  BIGINT,
  synced_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (database_id, schema_name, table_name)
);
CREATE INDEX IF NOT EXISTS idx_database_tables_tenant ON federis_database_tables(tenant_id);
CREATE INDEX IF NOT EXISTS idx_database_tables_lookup ON federis_database_tables(database_id, schema_name);
ALTER TABLE federis_database_tables ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_database_tables FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS database_tables_tenant_policy ON federis_database_tables;
CREATE POLICY database_tables_tenant_policy
  ON federis_database_tables
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

CREATE TABLE IF NOT EXISTS federis_database_columns (
  id              TEXT PRIMARY KEY,
  database_id     TEXT NOT NULL REFERENCES federis_database_catalog(database_id) ON DELETE CASCADE,
  tenant_id       TEXT NOT NULL,
  schema_name     TEXT NOT NULL,
  table_name      TEXT NOT NULL,
  column_name     TEXT NOT NULL,
  data_type       TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  is_nullable     BOOLEAN NOT NULL DEFAULT TRUE,
  is_primary_key  BOOLEAN NOT NULL DEFAULT FALSE,
  inferred        BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (database_id, schema_name, table_name, column_name)
);
CREATE INDEX IF NOT EXISTS idx_database_columns_tenant ON federis_database_columns(tenant_id);
CREATE INDEX IF NOT EXISTS idx_database_columns_lookup ON federis_database_columns(database_id, schema_name, table_name);
ALTER TABLE federis_database_columns ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_database_columns FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS database_columns_tenant_policy ON federis_database_columns;
CREATE POLICY database_columns_tenant_policy
  ON federis_database_columns
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

CREATE TABLE IF NOT EXISTS federis_database_relationships (
  id                  TEXT PRIMARY KEY,
  database_id         TEXT NOT NULL REFERENCES federis_database_catalog(database_id) ON DELETE CASCADE,
  tenant_id           TEXT NOT NULL,
  schema_name         TEXT NOT NULL,
  from_table          TEXT NOT NULL,
  target_schema       TEXT,
  target_table        TEXT NOT NULL,
  relationship_type   TEXT NOT NULL CHECK (relationship_type IN ('one_to_one', 'one_to_many', 'many_to_one', 'many_to_many')),
  join_condition      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_database_relationships_tenant ON federis_database_relationships(tenant_id);
CREATE INDEX IF NOT EXISTS idx_database_relationships_lookup ON federis_database_relationships(database_id, schema_name, from_table);
ALTER TABLE federis_database_relationships ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_database_relationships FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS database_relationships_tenant_policy ON federis_database_relationships;
CREATE POLICY database_relationships_tenant_policy
  ON federis_database_relationships
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));


-- Observability trace for every database-routed (or hybrid) query, per spec
-- section 14 — one row per DatabaseQueryRetrievalProvider.search() call.
CREATE TABLE IF NOT EXISTS federis_query_traces (
  id                      TEXT PRIMARY KEY,
  request_id              TEXT NOT NULL,
  tenant_id               TEXT NOT NULL,
  user_id                 TEXT,
  question                TEXT NOT NULL,
  route                   TEXT NOT NULL,
  route_confidence        REAL,
  source_requirements     JSONB NOT NULL DEFAULT '[]'::jsonb,
  candidate_databases     JSONB NOT NULL DEFAULT '[]'::jsonb,
  selected_database_id    TEXT,
  generated_query         JSONB,
  validation_result       JSONB,
  execution_duration_ms   INTEGER,
  rows_returned           INTEGER,
  error                   TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_query_traces_tenant_time ON federis_query_traces(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_query_traces_request ON federis_query_traces(request_id);
ALTER TABLE federis_query_traces ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_query_traces FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS query_traces_tenant_policy ON federis_query_traces;
CREATE POLICY query_traces_tenant_policy
  ON federis_query_traces
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_query_traces IS
  'One row per query-router decision + (when routed to DATABASE/HYBRID) discovery/generation/validation/execution outcome. Read by the query-trace inspection admin endpoint; never contains raw credentials or full row data, only row counts.';
