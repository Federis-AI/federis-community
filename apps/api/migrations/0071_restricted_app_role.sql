-- Migration: 0071_restricted_app_role.sql
-- Description: Provisions "federis_app" — a non-superuser, non-owner Postgres
--   role for the application's live request-serving connection
--   (FEDERIS_POSTGRES_URL going forward), distinct from whatever role runs
--   migrations (FEDERIS_POSTGRES_ADMIN_URL). This is required for Row-Level
--   Security to have any effect at all: Postgres superusers bypass RLS
--   unconditionally, FORCE ROW LEVEL SECURITY included. Verified directly
--   against this platform's actual deployment topology — the role named in
--   POSTGRES_USER (default "federis", see ops/azure/deploy-azure-minimum-test.sh)
--   is created as a full superuser by the vanilla postgres Docker image,
--   and Postgres refuses to let it strip its own superuser bit:
--     ALTER ROLE federis WITH NOSUPERUSER;
--     ERROR: permission denied to alter role
--     DETAIL: The bootstrap user must have the SUPERUSER attribute.
--
--   IMPORTANT — this migration alone does NOT fix anything by itself. It
--   only creates the role. The fix only takes effect once:
--     1. An operator sets a real password: ALTER ROLE federis_app WITH PASSWORD '<generated secret>';
--        (the placeholder below must never be left in place)
--     2. FEDERIS_POSTGRES_URL is repointed at federis_app's credentials for
--        the app's live-serving connection.
--     3. FEDERIS_POSTGRES_ADMIN_URL is set to the existing superuser
--        credential, so migrations keep running with the privileges they need.
--   Until all three are done, the app keeps using the superuser connection
--   exactly as before — this migration is safe to ship ahead of that
--   credential rotation without changing any runtime behavior.
-- Created: 2026-08-20

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'federis_app') THEN
    CREATE ROLE federis_app LOGIN PASSWORD 'REPLACE_VIA_OPS_SECRET_ROTATION_BEFORE_USE';
  END IF;
END $$;

-- Idempotent: safe to re-run, and re-asserts these attributes even if the
-- role already existed with something else set.
ALTER ROLE federis_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO federis_app', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO federis_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO federis_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO federis_app;

-- Ensures tables/sequences created by FUTURE migrations (run by whichever
-- role executes them — the admin/superuser credential) are automatically
-- granted to federis_app too, without needing a follow-up GRANT every time
-- a new migration adds a table.
DO $$
BEGIN
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO federis_app',
    current_user
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO federis_app',
    current_user
  );
END $$;
