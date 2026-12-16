-- Migration 0149: tenant-data views no longer bypass row-level security.
--
-- Migrations 0009-0012 granted SELECT on fifteen audit, verification,
-- incident and model views to PUBLIC (or to the role "authenticated").
-- A view reads its tables with its owner's rights, and the owner is not
-- subject to row-level security (RLS is enabled, not forced). So any
-- database login could read every tenant's rows through these views,
-- including tenant ids and violation descriptions. The API does not read
-- these views; it queries the tables under RLS.
--
-- For each view that still exists:
--   * revoke the PUBLIC and "authenticated" grants, on every PostgreSQL
--     version, so only the owner and roles granted explicitly can read it;
--   * on PostgreSQL 15 or later, set security_invoker, so a role granted
--     the view later reads the tables under its own rights and RLS policies.
-- The owner keeps full access, so nothing the application does changes.

DO $$
DECLARE
  view_name text;
  view_oid regclass;
  invoker_supported boolean := current_setting('server_version_num')::int >= 150000;
  authenticated_exists boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
BEGIN
  FOREACH view_name IN ARRAY ARRAY[
    'v_models_pending_approval',
    'v_model_compliance_summary',
    'v_recent_verification_jobs',
    'v_critical_violations',
    'v_chain_health_by_tenant',
    'v_active_verification_jobs',
    'v_failed_verification_jobs',
    'v_integrity_status_dashboard',
    'v_integrity_alerts',
    'v_verification_job_stats',
    'v_active_incidents',
    'v_critical_incidents',
    'v_incident_stats',
    'v_incident_mttr',
    'v_tenant_impact_summary'
  ] LOOP
    view_oid := to_regclass(view_name);
    CONTINUE WHEN view_oid IS NULL
      OR (SELECT relkind FROM pg_class WHERE oid = view_oid) <> 'v';

    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', view_oid);
    IF authenticated_exists THEN
      EXECUTE format('REVOKE ALL ON %s FROM authenticated', view_oid);
    END IF;
    IF invoker_supported THEN
      EXECUTE format('ALTER VIEW %s SET (security_invoker = true)', view_oid);
    END IF;
  END LOOP;
END
$$;
