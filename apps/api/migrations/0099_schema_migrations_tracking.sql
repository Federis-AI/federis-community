-- Migration 0099: real migration-tracking table
--
-- Until now, PostgresAdminRegistry.runMigrations (admin-registry.ts) had no
-- record of which migration files had actually been applied — it simply
-- re-executed every .sql file in this directory on every single boot, and
-- relied on the SQL itself throwing a "already exists"-shaped error
-- (isAlreadyAppliedMigrationError) to know a schema-changing migration had
-- already run. That works for DDL (CREATE TABLE/POLICY/TRIGGER), which
-- naturally errors the second time.
--
-- It silently does NOT work for a migration written as a plain data seed —
-- e.g. 0026_seed_bankhq_cio_demo.sql's `INSERT ... ON CONFLICT DO UPDATE`
-- statements. Those never error, so they were never "skipped" — they
-- re-ran, in full, on every restart, quietly re-inserting demo rows a user
-- had deliberately deleted (confirmed live: BankHQ Data Connectors
-- reappearing after every federis-api restart).
--
-- This table plus the corresponding runMigrations rewrite makes every
-- migration run at most once, ever, regardless of whether its own SQL
-- would otherwise be safe to repeat.
CREATE TABLE IF NOT EXISTS federis_schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
