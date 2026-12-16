#!/bin/sh
# Copyright (c) 2026 AI Arsenal Private Limited.
# SPDX-License-Identifier: Apache-2.0
#
# Applies apps/api/migrations to the Docker Compose PostgreSQL before the API
# starts. It records each file in federis_schema_migrations, the same ledger
# the API's own startup migration step (PostgresAdminRegistry.runMigrations)
# reads, so the two never re-run each other's work and later starts apply only
# new migrations without resetting data.
#
# Needed because the API reads some tables while registering its routes,
# before its own migration step runs, so it cannot create a schema on an
# empty database by itself. Connection settings come from the PG* variables.

set -eu

MIGRATIONS_DIR="${MIGRATIONS_DIR:-/migrations}"

until pg_isready -q; do
  echo "waiting for PostgreSQL at ${PGHOST:-localhost}:${PGPORT:-5432}..."
  sleep 1
done

psql -v ON_ERROR_STOP=1 -q -c "
CREATE TABLE IF NOT EXISTS federis_schema_migrations (
    filename text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
);"

applied=0
skipped=0
for migration_file in $(find "$MIGRATIONS_DIR" -maxdepth 1 -name '*.sql' -type f | sort); do
  filename="$(basename "$migration_file")"
  exists="$(psql -tAc "SELECT COUNT(*) FROM federis_schema_migrations WHERE filename = '$filename'")"
  if [ "$exists" = "1" ]; then
    skipped=$((skipped + 1))
    continue
  fi
  echo "applying $filename"
  # Migrations manage their own transactions (many contain BEGIN/COMMIT), so
  # each file runs as written; a failure stops before it is recorded.
  psql -v ON_ERROR_STOP=1 -q -f "$migration_file"
  psql -v ON_ERROR_STOP=1 -q -c "INSERT INTO federis_schema_migrations (filename) VALUES ('$filename') ON CONFLICT (filename) DO NOTHING;"
  applied=$((applied + 1))
done

echo "migrations complete: $applied applied, $skipped already present"
