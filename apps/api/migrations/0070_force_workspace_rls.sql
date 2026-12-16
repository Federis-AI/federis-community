-- Migration: 0070_force_workspace_rls.sql
-- Description: FORCE row-level security on the three tables introduced in
--   migration 0067 (federis_workspaces, federis_user_workspaces,
--   federis_workspace_audit_log). Plain ENABLE ROW LEVEL SECURITY does NOT
--   apply to a table's owner — and in this platform's real deployment
--   topology, the application's own database role (POSTGRES_USER, e.g.
--   "federis" per ops/azure/deploy-azure-minimum-test.sh) is created by the
--   vanilla postgres Docker image as a full superuser with rolbypassrls=true,
--   and owns every table created via migrations. Verified directly:
--
--     SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname='federis';
--      rolname | rolsuper | rolbypassrls
--      federis | t        | t
--
--   Without FORCE, RLS on these tables is completely inert against the
--   app's own connection — every "isolated" query silently returns rows
--   from every tenant. workspace-admin.ts and employee-directory.ts already
--   correctly set app.current_tenant_id via set_config before every query
--   touching these three tables, so FORCE is safe here: it only starts
--   enforcing what the application code already assumes is enforced.
--
--   This is scoped deliberately to only the tables added this session.
--   The same underlying gap affects ~100+ other ENABLE-only tables across
--   the platform (federis_departments' siblings were already fixed via
--   migration 0029's explicit FORCE loop, but most others were not) — that
--   is a pre-existing, platform-wide issue requiring a dedicated audit of
--   each table's access pattern before a blanket fix, since at least one
--   table (federis_tenants) is queried by code that never sets the RLS
--   session variable at all, and forcing it blindly would break tenant
--   administration outright. Out of scope for this migration; tracked
--   separately.
-- Created: 2026-08-20

ALTER TABLE federis_workspaces FORCE ROW LEVEL SECURITY;
ALTER TABLE federis_user_workspaces FORCE ROW LEVEL SECURITY;
ALTER TABLE federis_workspace_audit_log FORCE ROW LEVEL SECURITY;
