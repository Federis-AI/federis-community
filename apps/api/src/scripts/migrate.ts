// Standalone migration runner: applies pending SQL migrations in order.
// Usage: pnpm db:migrate (or pnpm --filter @federis/api db:migrate)
//
// Run it once on an empty database before the first API start: the API
// reads some tables while it registers its routes, before its own startup
// migration step (PostgresAdminRegistry.runMigrations) runs.
//
// It keeps the same ledger as the API and the Docker Compose migrate step
// (federis_schema_migrations): a file listed there is never run again, so a
// later run applies only new migrations and never resets data.

import { readdir, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

import { DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS } from "../infrastructure/postgres-pool.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "../../migrations");

// Migrations run DDL and need an elevated credential. Prefer the admin URL
// (FEDERIS_POSTGRES_ADMIN_URL) when set: the restricted FEDERIS_POSTGRES_URL
// role used for live query traffic may not be allowed to create tables,
// roles or policies.
const connectionString =
  process.env.FEDERIS_POSTGRES_ADMIN_URL || process.env.FEDERIS_POSTGRES_URL;
if (!connectionString) {
  console.error("Neither FEDERIS_POSTGRES_ADMIN_URL nor FEDERIS_POSTGRES_URL is set");
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString,
  max: 1,
  connectionTimeoutMillis:
    Number(process.env.FEDERIS_POSTGRES_CONNECT_TIMEOUT_MS) || DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS
});

// The same codes the API treats as "this migration already ran" on a
// database that predates the ledger (admin-registry.ts).
const ALREADY_APPLIED_ERROR_CODES = new Set([
  "42701", // duplicate_column
  "42710", // duplicate_object
  "42P13", // duplicate function signature
  "42P06", // duplicate_schema
  "42P07" // duplicate_table, also duplicate indexes
]);

// Pure INSERT ... ON CONFLICT DO UPDATE, so a re-run never errors; on a
// database seeded before the ledger existed it is marked applied instead of
// re-seeding demo rows someone may have deleted (as the API does).
const PRE_LEDGER_SEED = "0026_seed_bankhq_cio_demo.sql";

async function run() {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();

  await pool.query(
    `create table if not exists federis_schema_migrations (
       filename text primary key,
       applied_at timestamptz not null default now()
     )`
  );
  const appliedRows = await pool.query<{ filename: string }>(
    "select filename from federis_schema_migrations"
  );
  const applied = new Set(appliedRows.rows.map((row) => row.filename));
  const record = (file: string) =>
    pool.query(
      "insert into federis_schema_migrations (filename) values ($1) on conflict (filename) do nothing",
      [file]
    );

  if (!applied.has(PRE_LEDGER_SEED) && files.includes(PRE_LEDGER_SEED)) {
    const seeded = await pool
      .query("select 1 from federis_tenants where tenant_id = 'tenant_bankhq_demo'")
      .catch(() => ({ rows: [] as unknown[] }));
    if (seeded.rows.length > 0) {
      await record(PRE_LEDGER_SEED);
      applied.add(PRE_LEDGER_SEED);
    }
  }

  let ran = 0;
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(join(MIGRATIONS_DIR, file), "utf8");
    const client = await pool.connect();
    try {
      // Migrations manage their own transactions (many contain BEGIN/COMMIT).
      await client.query(sql);
      console.log(`  applied ${file}`);
    } catch (err: unknown) {
      await client.query("ROLLBACK").catch(() => undefined);
      const code = (err as { code?: string }).code;
      if (!code || !ALREADY_APPLIED_ERROR_CODES.has(code)) {
        console.error(`  failed ${file}: ${(err as Error).message}`);
        throw err;
      }
      console.log(`  ${file} was already applied; recording it`);
    } finally {
      client.release();
    }
    await record(file);
    ran++;
  }

  console.log(`Migrations complete: ${ran} applied, ${files.length - ran} already present.`);
}

run()
  .then(() => pool.end())
  .catch((err) => {
    console.error("Migration failed:", (err as Error).message);
    void pool.end();
    process.exit(1);
  });
