-- Migration: 0076_fix_tenant_id_uuid_columns.sql
-- Description: Fix widespread tenant_id column type mismatch.
--
-- Platform tenant identifiers are plain text slugs (e.g. "bharat-gov",
-- "defense-force", "platform", "default-system-tenant") as established by
-- federis_tenants.tenant_id TEXT PRIMARY KEY (0005_tenant_isolation.sql).
-- A number of later feature migrations (0009-0045) mistakenly declared their
-- tenant_id (and related) columns as UUID instead of TEXT. Any query that
-- filters/writes tenant_id with a real (non-UUID) tenant slug against those
-- columns throws "invalid input syntax for type uuid", which surfaces as an
-- unhandled 500 (e.g. GET /api/admin/audit/verification-jobs).
--
-- federis_sso_configurations.tenant_id is intentionally excluded: that column
-- stores the customer's external identity provider's directory/tenant GUID
-- (e.g. an Azure AD tenant ID) for SSO federation, not the platform tenant_id,
-- and is genuinely UUID-shaped there.
--
-- This migration:
--   1. Drops the views/materialized views that directly select an affected
--      tenant_id column (required before ALTER COLUMN TYPE can proceed).
--   2. Converts every affected tenant_id-family column from UUID to TEXT.
--   3. Recreates the dropped views/materialized views unchanged.
--   4. Fixes stored functions whose parameter/variable types referenced the
--      old UUID tenant_id.

-- ============================================================================
-- SECTION 1: Drop views/materialized views that depend on affected columns
-- ============================================================================

DROP VIEW IF EXISTS v_models_pending_approval;
DROP VIEW IF EXISTS v_model_compliance_summary;
DROP VIEW IF EXISTS v_recent_verification_jobs;
DROP VIEW IF EXISTS v_critical_violations;
DROP VIEW IF EXISTS v_chain_health_by_tenant;
DROP VIEW IF EXISTS v_active_verification_jobs;
DROP VIEW IF EXISTS v_failed_verification_jobs;
DROP VIEW IF EXISTS v_integrity_status_dashboard;
DROP VIEW IF EXISTS federis_monthly_tenant_costs;
DROP MATERIALIZED VIEW IF EXISTS federis_metrics_hourly;
DROP MATERIALIZED VIEW IF EXISTS federis_trace_summary;

-- ============================================================================
-- SECTION 1b: Drop RLS policies that reference an affected tenant_id column
-- ============================================================================
-- Every one of these policies compares tenant_id (or a sibling column) to
-- current_setting('app.current_tenant_id', true)::UUID — the same broken
-- assumption as the column declarations themselves (app.current_tenant_id is
-- always set to the platform tenant slug, e.g. 0100_quota-engine.ts style
-- set_config('app.current_tenant_id', tenantId, true), never a UUID). They
-- are dropped here (required before ALTER COLUMN TYPE can proceed) and
-- recreated in Section 2b with the ::UUID cast removed.
--
-- federis_sso_configurations' policies are NOT touched: that table's
-- tenant_id is an external IdP directory GUID, not the platform tenant_id,
-- and is intentionally left as UUID (see header note).

-- 0009_model_provenance.sql
DROP POLICY IF EXISTS model_approvals_tenant_select ON federis_model_approvals;
DROP POLICY IF EXISTS model_approvals_tenant_insert ON federis_model_approvals;
DROP POLICY IF EXISTS model_approvals_own_update ON federis_model_approvals;
DROP POLICY IF EXISTS signature_audit_tenant_select ON federis_model_signature_audit;
DROP POLICY IF EXISTS signature_audit_tenant_insert ON federis_model_signature_audit;

-- 0010_audit_verification.sql
DROP POLICY IF EXISTS audit_jobs_tenant_select ON federis_audit_verification_jobs;
DROP POLICY IF EXISTS audit_jobs_tenant_insert ON federis_audit_verification_jobs;
DROP POLICY IF EXISTS audit_jobs_tenant_update ON federis_audit_verification_jobs;
DROP POLICY IF EXISTS violations_tenant_select ON federis_audit_integrity_violations;
DROP POLICY IF EXISTS violations_tenant_insert ON federis_audit_integrity_violations;
DROP POLICY IF EXISTS violations_tenant_update ON federis_audit_integrity_violations;
DROP POLICY IF EXISTS chain_state_tenant_select ON federis_audit_chain_state;
DROP POLICY IF EXISTS chain_state_tenant_insert ON federis_audit_chain_state;

-- 0011_audit_verification.sql
DROP POLICY IF EXISTS verification_jobs_tenant_select ON audit_verification_jobs;
DROP POLICY IF EXISTS verification_jobs_tenant_insert ON audit_verification_jobs;
DROP POLICY IF EXISTS verification_jobs_tenant_update ON audit_verification_jobs;
DROP POLICY IF EXISTS integrity_status_tenant_select ON audit_integrity_status;
DROP POLICY IF EXISTS integrity_status_tenant_write ON audit_integrity_status;

-- 0014_policy_synthesis.sql
DROP POLICY IF EXISTS synthesis_jobs_tenant_isolation ON federis_policy_synthesis_jobs;
DROP POLICY IF EXISTS generated_policies_tenant_isolation ON federis_generated_policies;
DROP POLICY IF EXISTS policy_templates_access ON federis_policy_templates;
DROP POLICY IF EXISTS policy_conflicts_tenant_isolation ON federis_policy_conflicts;
DROP POLICY IF EXISTS policy_test_results_tenant_isolation ON federis_policy_test_results;
DROP POLICY IF EXISTS policy_suggestions_tenant_isolation ON federis_policy_suggestions;

-- 0015_cost_optimization.sql
DROP POLICY IF EXISTS cost_tracking_tenant_isolation ON federis_cost_tracking;
DROP POLICY IF EXISTS budgets_access ON federis_budgets;
DROP POLICY IF EXISTS budget_alerts_tenant_isolation ON federis_budget_alerts;
DROP POLICY IF EXISTS cost_forecasts_access ON federis_cost_forecasts;
DROP POLICY IF EXISTS cost_recommendations_tenant_isolation ON federis_cost_recommendations;
DROP POLICY IF EXISTS cost_allocation_rules_access ON federis_cost_allocation_rules;

-- 0016_federated_learning.sql (includes policies with cross-table subqueries
-- on federis_fl_participants.tenant_id / federis_fl_experiments.coordinator_tenant_id)
DROP POLICY IF EXISTS fl_experiments_access ON federis_fl_experiments;
DROP POLICY IF EXISTS fl_participants_access ON federis_fl_participants;
DROP POLICY IF EXISTS fl_updates_access ON federis_fl_participant_updates;
DROP POLICY IF EXISTS fl_budget_access ON federis_fl_privacy_budget;

-- 0017_external_integrations.sql
DROP POLICY IF EXISTS ticketing_integrations_access ON federis_ticketing_integrations;
DROP POLICY IF EXISTS ticketing_sync_tenant_isolation ON federis_ticketing_sync_records;
DROP POLICY IF EXISTS siem_integrations_access ON federis_siem_integrations;
DROP POLICY IF EXISTS siem_queue_tenant_isolation ON federis_siem_event_queue;
DROP POLICY IF EXISTS datawarehouse_syncs_access ON federis_datawarehouse_syncs;
DROP POLICY IF EXISTS webhooks_tenant_isolation ON federis_webhook_configurations;

-- 0018_gitops_cicd.sql (stage_runs_access has a cross-table subquery on
-- federis_cicd_pipeline_runs.tenant_id)
DROP POLICY IF EXISTS gitops_repos_access ON federis_gitops_repositories;
DROP POLICY IF EXISTS gitops_apps_tenant_isolation ON federis_gitops_applications;
DROP POLICY IF EXISTS gitops_sync_tenant_isolation ON federis_gitops_sync_history;
DROP POLICY IF EXISTS cicd_pipelines_tenant_isolation ON federis_cicd_pipelines;
DROP POLICY IF EXISTS pipeline_runs_tenant_isolation ON federis_cicd_pipeline_runs;
DROP POLICY IF EXISTS stage_runs_access ON federis_cicd_stage_runs;
DROP POLICY IF EXISTS deployments_tenant_isolation ON federis_deployment_history;

-- 0019_metrics_dashboards.sql (widgets_access has a cross-table subquery on
-- federis_custom_dashboards.tenant_id)
DROP POLICY IF EXISTS metrics_streams_tenant_isolation ON federis_metrics_streams;
DROP POLICY IF EXISTS dashboards_access ON federis_custom_dashboards;
DROP POLICY IF EXISTS widgets_access ON federis_dashboard_widgets;
DROP POLICY IF EXISTS correlations_tenant_isolation ON federis_metric_correlations;
DROP POLICY IF EXISTS metric_alerts_tenant_isolation ON federis_metric_alerts;

-- 0020_distributed_tracing.sql
DROP POLICY IF EXISTS trace_spans_tenant_isolation ON federis_trace_spans;
DROP POLICY IF EXISTS service_deps_tenant_isolation ON federis_service_dependencies;
DROP POLICY IF EXISTS perf_profiles_tenant_isolation ON federis_performance_profiles;
DROP POLICY IF EXISTS bottleneck_tenant_isolation ON federis_bottleneck_analysis;

-- 0021_model_lifecycle.sql
DROP POLICY IF EXISTS model_versions_tenant_isolation ON federis_model_versions;
DROP POLICY IF EXISTS experiments_tenant_isolation ON federis_model_experiments;
DROP POLICY IF EXISTS deployments_tenant_isolation ON federis_model_deployments;
DROP POLICY IF EXISTS rollbacks_tenant_isolation ON federis_model_rollbacks;
DROP POLICY IF EXISTS ab_experiments_tenant_isolation ON federis_ab_experiments;
DROP POLICY IF EXISTS experiment_results_tenant_isolation ON federis_experiment_results;

-- 0045_model_lifecycle_api_alignment.sql
DROP POLICY IF EXISTS model_experiment_runs_tenant_isolation ON federis_model_experiment_runs;

-- ============================================================================
-- SECTION 2: Convert tenant_id-family columns from UUID to TEXT
-- ============================================================================

-- 0009_model_provenance.sql
ALTER TABLE IF EXISTS federis_model_catalog ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_model_approvals ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_model_signature_audit ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0010_audit_verification.sql
ALTER TABLE IF EXISTS federis_audit_verification_jobs ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_audit_integrity_violations ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_audit_chain_state ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0011_audit_verification.sql
ALTER TABLE IF EXISTS audit_verification_jobs ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS audit_integrity_status ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0014_policy_synthesis.sql
ALTER TABLE IF EXISTS federis_policy_synthesis_jobs ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_generated_policies ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_policy_templates ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_policy_conflicts ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_policy_test_results ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_policy_suggestions ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0015_cost_optimization.sql
ALTER TABLE IF EXISTS federis_cost_tracking ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_budgets ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_budget_alerts ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_cost_forecasts ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_cost_recommendations ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_cost_allocation_rules ALTER COLUMN source_tenant_id TYPE TEXT USING source_tenant_id::text;
ALTER TABLE IF EXISTS federis_cost_allocation_rules ALTER COLUMN target_tenant_id TYPE TEXT USING target_tenant_id::text;

-- 0016_federated_learning.sql
ALTER TABLE IF EXISTS federis_fl_experiments ALTER COLUMN coordinator_tenant_id TYPE TEXT USING coordinator_tenant_id::text;
ALTER TABLE IF EXISTS federis_fl_participants ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0017_external_integrations.sql
-- NOTE: federis_sso_configurations.tenant_id intentionally excluded (see header).
ALTER TABLE IF EXISTS federis_ticketing_integrations ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_ticketing_sync_records ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_siem_integrations ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_siem_event_queue ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_datawarehouse_syncs ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_webhook_configurations ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0018_gitops_cicd.sql
ALTER TABLE IF EXISTS federis_gitops_repositories ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_gitops_applications ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_gitops_sync_history ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_cicd_pipelines ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_cicd_pipeline_runs ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_deployment_history ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0019_metrics_dashboards.sql
ALTER TABLE IF EXISTS federis_metrics_streams ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_custom_dashboards ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_metric_correlations ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_metric_alerts ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0020_distributed_tracing.sql
ALTER TABLE IF EXISTS federis_trace_spans ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_service_dependencies ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_performance_profiles ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_bottleneck_analysis ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0021_model_lifecycle.sql
ALTER TABLE IF EXISTS federis_model_versions ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_model_experiments ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_model_deployments ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_model_rollbacks ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_ab_experiments ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_experiment_results ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0039_backup_dr.sql
ALTER TABLE IF EXISTS federis_backup_jobs ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_backup_schedules ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_dr_drills ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;
ALTER TABLE IF EXISTS federis_backup_targets ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- 0045_model_lifecycle_api_alignment.sql
ALTER TABLE IF EXISTS federis_model_experiment_runs ALTER COLUMN tenant_id TYPE TEXT USING tenant_id::text;

-- ============================================================================
-- SECTION 2b: Recreate RLS policies with the ::UUID cast removed
-- ============================================================================
-- app.current_tenant_id is a session GUC set via set_config() from the
-- application's platform tenant slug (see e.g. quota-engine.ts,
-- chat-artifacts.ts, employee-directory.ts, consent-registry.ts,
-- governed-actions.ts) and is compared here as plain TEXT against the
-- now-TEXT tenant_id columns.

-- 0009_model_provenance.sql
CREATE POLICY model_approvals_tenant_select ON federis_model_approvals
    FOR SELECT
    USING (tenant_id = current_setting('app.current_tenant_id', true));

CREATE POLICY model_approvals_tenant_insert ON federis_model_approvals
    FOR INSERT
    WITH CHECK (
        tenant_id = current_setting('app.current_tenant_id', true) AND
        approver_id = current_setting('app.current_user_id', true)::UUID
    );

CREATE POLICY model_approvals_own_update ON federis_model_approvals
    FOR UPDATE
    USING (
        tenant_id = current_setting('app.current_tenant_id', true) AND
        approver_id = current_setting('app.current_user_id', true)::UUID
    );

CREATE POLICY signature_audit_tenant_select ON federis_model_signature_audit
    FOR SELECT
    USING (tenant_id = current_setting('app.current_tenant_id', true));

CREATE POLICY signature_audit_tenant_insert ON federis_model_signature_audit
    FOR INSERT
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

-- 0010_audit_verification.sql
CREATE POLICY audit_jobs_tenant_select ON federis_audit_verification_jobs
    FOR SELECT
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY audit_jobs_tenant_insert ON federis_audit_verification_jobs
    FOR INSERT
    WITH CHECK (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY audit_jobs_tenant_update ON federis_audit_verification_jobs
    FOR UPDATE
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY violations_tenant_select ON federis_audit_integrity_violations
    FOR SELECT
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY violations_tenant_insert ON federis_audit_integrity_violations
    FOR INSERT
    WITH CHECK (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY violations_tenant_update ON federis_audit_integrity_violations
    FOR UPDATE
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY chain_state_tenant_select ON federis_audit_chain_state
    FOR SELECT
    USING (tenant_id = current_setting('app.current_tenant_id', true));

CREATE POLICY chain_state_tenant_insert ON federis_audit_chain_state
    FOR INSERT
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

-- 0011_audit_verification.sql
CREATE POLICY verification_jobs_tenant_select ON audit_verification_jobs
  FOR SELECT
  USING (
    tenant_id IS NULL OR
    tenant_id = current_setting('app.current_tenant_id', true)
  );

CREATE POLICY verification_jobs_tenant_insert ON audit_verification_jobs
  FOR INSERT
  WITH CHECK (
    tenant_id IS NULL OR
    tenant_id = current_setting('app.current_tenant_id', true)
  );

CREATE POLICY verification_jobs_tenant_update ON audit_verification_jobs
  FOR UPDATE
  USING (
    tenant_id IS NULL OR
    tenant_id = current_setting('app.current_tenant_id', true)
  );

CREATE POLICY integrity_status_tenant_select ON audit_integrity_status
  FOR SELECT
  USING (
    tenant_id IS NULL OR
    tenant_id = current_setting('app.current_tenant_id', true)
  );

CREATE POLICY integrity_status_tenant_write ON audit_integrity_status
  FOR ALL
  USING (
    tenant_id IS NULL OR
    tenant_id = current_setting('app.current_tenant_id', true)
  )
  WITH CHECK (
    tenant_id IS NULL OR
    tenant_id = current_setting('app.current_tenant_id', true)
  );

-- 0014_policy_synthesis.sql
CREATE POLICY synthesis_jobs_tenant_isolation ON federis_policy_synthesis_jobs
    FOR ALL
    USING (tenant_id = current_setting('app.current_tenant_id', true));

CREATE POLICY generated_policies_tenant_isolation ON federis_generated_policies
    FOR ALL
    USING (tenant_id = current_setting('app.current_tenant_id', true));

CREATE POLICY policy_templates_access ON federis_policy_templates
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY policy_conflicts_tenant_isolation ON federis_policy_conflicts
    FOR ALL
    USING (tenant_id = current_setting('app.current_tenant_id', true));

CREATE POLICY policy_test_results_tenant_isolation ON federis_policy_test_results
    FOR ALL
    USING (tenant_id = current_setting('app.current_tenant_id', true));

CREATE POLICY policy_suggestions_tenant_isolation ON federis_policy_suggestions
    FOR ALL
    USING (tenant_id = current_setting('app.current_tenant_id', true));

-- 0015_cost_optimization.sql
CREATE POLICY cost_tracking_tenant_isolation ON federis_cost_tracking
    FOR ALL
    USING (tenant_id = current_setting('app.current_tenant_id', true));

CREATE POLICY budgets_access ON federis_budgets
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY budget_alerts_tenant_isolation ON federis_budget_alerts
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY cost_forecasts_access ON federis_cost_forecasts
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY cost_recommendations_tenant_isolation ON federis_cost_recommendations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY cost_allocation_rules_access ON federis_cost_allocation_rules
    FOR ALL
    USING (
        source_tenant_id IS NULL OR
        source_tenant_id = current_setting('app.current_tenant_id', true) OR
        target_tenant_id = current_setting('app.current_tenant_id', true)
    );

-- 0016_federated_learning.sql
CREATE POLICY fl_experiments_access ON federis_fl_experiments
    FOR ALL
    USING (
        coordinator_tenant_id IS NULL OR
        coordinator_tenant_id = current_setting('app.current_tenant_id', true) OR
        experiment_id IN (
            SELECT experiment_id FROM federis_fl_participants
            WHERE tenant_id = current_setting('app.current_tenant_id', true)
        )
    );

CREATE POLICY fl_participants_access ON federis_fl_participants
    FOR ALL
    USING (
        tenant_id = current_setting('app.current_tenant_id', true) OR
        experiment_id IN (
            SELECT experiment_id FROM federis_fl_experiments
            WHERE coordinator_tenant_id = current_setting('app.current_tenant_id', true)
        )
    );

CREATE POLICY fl_updates_access ON federis_fl_participant_updates
    FOR ALL
    USING (
        participant_id IN (
            SELECT participant_id FROM federis_fl_participants
            WHERE tenant_id = current_setting('app.current_tenant_id', true)
        ) OR
        round_id IN (
            SELECT r.round_id FROM federis_fl_training_rounds r
            JOIN federis_fl_experiments e ON r.experiment_id = e.experiment_id
            WHERE e.coordinator_tenant_id = current_setting('app.current_tenant_id', true)
        )
    );

CREATE POLICY fl_budget_access ON federis_fl_privacy_budget
    FOR ALL
    USING (
        participant_id IS NULL OR
        participant_id IN (
            SELECT participant_id FROM federis_fl_participants
            WHERE tenant_id = current_setting('app.current_tenant_id', true)
        )
    );

-- 0017_external_integrations.sql
CREATE POLICY ticketing_integrations_access ON federis_ticketing_integrations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY ticketing_sync_tenant_isolation ON federis_ticketing_sync_records
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY siem_integrations_access ON federis_siem_integrations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY siem_queue_tenant_isolation ON federis_siem_event_queue
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY datawarehouse_syncs_access ON federis_datawarehouse_syncs
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY webhooks_tenant_isolation ON federis_webhook_configurations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

-- 0018_gitops_cicd.sql
CREATE POLICY gitops_repos_access ON federis_gitops_repositories
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY gitops_apps_tenant_isolation ON federis_gitops_applications
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY gitops_sync_tenant_isolation ON federis_gitops_sync_history
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY cicd_pipelines_tenant_isolation ON federis_cicd_pipelines
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY pipeline_runs_tenant_isolation ON federis_cicd_pipeline_runs
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY stage_runs_access ON federis_cicd_stage_runs
    FOR ALL
    USING (
        run_id IN (
            SELECT run_id FROM federis_cicd_pipeline_runs
            WHERE tenant_id IS NULL OR tenant_id = current_setting('app.current_tenant_id', true)
        )
    );

CREATE POLICY deployments_tenant_isolation ON federis_deployment_history
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

-- 0019_metrics_dashboards.sql
CREATE POLICY metrics_streams_tenant_isolation ON federis_metrics_streams
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY dashboards_access ON federis_custom_dashboards
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true) OR
        visibility IN ('ORGANIZATION', 'PUBLIC')
    );

CREATE POLICY widgets_access ON federis_dashboard_widgets
    FOR ALL
    USING (
        EXISTS (
            SELECT 1
            FROM federis_custom_dashboards
            WHERE federis_custom_dashboards.dashboard_id = federis_dashboard_widgets.dashboard_id
            AND (
                tenant_id IS NULL OR
                tenant_id = current_setting('app.current_tenant_id', true) OR
                visibility IN ('ORGANIZATION', 'PUBLIC')
            )
        )
    );

CREATE POLICY correlations_tenant_isolation ON federis_metric_correlations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY metric_alerts_tenant_isolation ON federis_metric_alerts
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

-- 0020_distributed_tracing.sql
CREATE POLICY trace_spans_tenant_isolation ON federis_trace_spans
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY service_deps_tenant_isolation ON federis_service_dependencies
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY perf_profiles_tenant_isolation ON federis_performance_profiles
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY bottleneck_tenant_isolation ON federis_bottleneck_analysis
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

-- 0021_model_lifecycle.sql
CREATE POLICY model_versions_tenant_isolation ON federis_model_versions
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY experiments_tenant_isolation ON federis_model_experiments
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY deployments_tenant_isolation ON federis_model_deployments
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY rollbacks_tenant_isolation ON federis_model_rollbacks
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY ab_experiments_tenant_isolation ON federis_ab_experiments
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

CREATE POLICY experiment_results_tenant_isolation ON federis_experiment_results
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)
    );

-- 0045_model_lifecycle_api_alignment.sql
CREATE POLICY model_experiment_runs_tenant_isolation ON federis_model_experiment_runs
    FOR ALL USING (
      tenant_id IS NULL OR tenant_id = current_setting('app.current_tenant_id', true)
    )
    WITH CHECK (
      tenant_id IS NULL OR tenant_id = current_setting('app.current_tenant_id', true)
    );

-- ============================================================================
-- SECTION 3: Recreate dropped views/materialized views (unchanged definitions)
-- ============================================================================

CREATE OR REPLACE VIEW v_models_pending_approval AS
SELECT
    mc.model_id,
    mc.model_name,
    mc.approval_status,
    mc.requires_maker_checker,
    mc.approval_count,
    mc.signed_at,
    mc.signature_algorithm,
    mc.signer_identity,
    mc.sbom_ref IS NOT NULL AS has_sbom,
    mc.provenance_source_repo,
    mc.provenance_commit_sha,
    mc.tenant_id,
    COUNT(DISTINCT ma.approver_id) FILTER (WHERE ma.approval_status = 'APPROVED' AND ma.revoked_at IS NULL) AS approved_by_count,
    ARRAY_AGG(DISTINCT ma.approval_type) FILTER (WHERE ma.approval_status = 'APPROVED' AND ma.revoked_at IS NULL) AS approval_types_received
FROM federis_model_catalog mc
LEFT JOIN federis_model_approvals ma ON mc.model_id = ma.model_id
WHERE mc.requires_maker_checker = true
  AND mc.approval_status IN ('CANDIDATE', 'SECURITY_REVIEW', 'POLICY_REVIEW')
GROUP BY mc.model_id, mc.model_name, mc.approval_status, mc.requires_maker_checker,
         mc.approval_count, mc.signed_at, mc.signature_algorithm, mc.signer_identity,
         mc.sbom_ref, mc.provenance_source_repo, mc.provenance_commit_sha, mc.tenant_id;

CREATE OR REPLACE VIEW v_model_compliance_summary AS
SELECT
    mc.model_id,
    mc.model_name,
    mc.approval_status,
    mc.signature_digest IS NOT NULL AS is_signed,
    mc.signature_algorithm,
    mc.signed_at,
    mc.sbom_ref IS NOT NULL AS has_sbom,
    mc.sbom_format,
    mc.sbom_verified_at,
    mc.provenance_source_repo IS NOT NULL AS has_provenance,
    mc.provenance_commit_sha,
    mc.provenance_build_timestamp,
    mc.requires_maker_checker,
    mc.approval_count,
    CASE
        WHEN mc.signature_digest IS NOT NULL AND
             mc.sbom_ref IS NOT NULL AND
             mc.provenance_source_repo IS NOT NULL THEN 'FULL_COMPLIANCE'
        WHEN mc.signature_digest IS NOT NULL AND
             mc.sbom_ref IS NOT NULL THEN 'PARTIAL_COMPLIANCE'
        WHEN mc.signature_digest IS NOT NULL THEN 'SIGNATURE_ONLY'
        ELSE 'NON_COMPLIANT'
    END AS compliance_level,
    mc.tenant_id
FROM federis_model_catalog mc;

CREATE OR REPLACE VIEW v_recent_verification_jobs AS
SELECT
    job_id,
    status,
    verification_type,
    started_at,
    completed_at,
    events_verified,
    violations_found,
    chain_health_score,
    CASE
        WHEN chain_health_score >= 95 THEN 'EXCELLENT'
        WHEN chain_health_score >= 80 THEN 'GOOD'
        WHEN chain_health_score >= 60 THEN 'FAIR'
        WHEN chain_health_score < 60 THEN 'POOR'
        ELSE 'UNKNOWN'
    END AS health_status,
    tenant_id,
    initiated_by,
    EXTRACT(EPOCH FROM (completed_at - started_at)) AS duration_seconds
FROM federis_audit_verification_jobs
WHERE started_at > CURRENT_TIMESTAMP - INTERVAL '30 days'
ORDER BY started_at DESC;

CREATE OR REPLACE VIEW v_critical_violations AS
SELECT
    v.violation_id,
    v.job_id,
    v.violation_type,
    v.event_id,
    v.detected_at,
    v.severity,
    v.description,
    v.resolution_status,
    v.tenant_id,
    j.started_at AS job_started_at,
    j.chain_health_score AS job_health_score
FROM federis_audit_integrity_violations v
JOIN federis_audit_verification_jobs j ON v.job_id = j.job_id
WHERE v.severity IN ('HIGH', 'CRITICAL')
  AND v.resolution_status IN ('OPEN', 'INVESTIGATING')
ORDER BY
    CASE v.severity
        WHEN 'CRITICAL' THEN 1
        WHEN 'HIGH' THEN 2
        ELSE 3
    END,
    v.detected_at DESC;

CREATE OR REPLACE VIEW v_chain_health_by_tenant AS
SELECT
    tenant_id,
    COUNT(*) AS total_events,
    COUNT(*) FILTER (WHERE worm_lock_enabled = true) AS worm_enabled_count,
    COUNT(*) FILTER (
        WHERE worm_lock_enabled = true
          AND worm_lock_expires_at > CURRENT_TIMESTAMP
    ) AS worm_active_count,
    MIN(chain_position) AS min_position,
    MAX(chain_position) AS max_position,
    MAX(verified_at) AS last_verified_at,
    FLOOR(
        (COUNT(*) FILTER (WHERE worm_lock_enabled = true)::NUMERIC / NULLIF(COUNT(*), 0)::NUMERIC) * 100
    ) AS worm_coverage_percentage
FROM federis_audit_chain_state
GROUP BY tenant_id;

CREATE OR REPLACE VIEW v_active_verification_jobs AS
SELECT
  job_id,
  status,
  verification_type,
  events_verified,
  started_at,
  EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - started_at)) AS running_seconds,
  tenant_id,
  initiated_by
FROM audit_verification_jobs
WHERE status IN ('PENDING', 'RUNNING')
ORDER BY started_at ASC;

CREATE OR REPLACE VIEW v_failed_verification_jobs AS
SELECT
  job_id,
  status,
  result,
  verification_type,
  events_verified,
  started_at,
  completed_at,
  duration_ms,
  error_message,
  tenant_id
FROM audit_verification_jobs
WHERE (status = 'FAILED' OR result = 'FAIL')
  AND started_at > CURRENT_TIMESTAMP - INTERVAL '7 days'
ORDER BY started_at DESC;

CREATE OR REPLACE VIEW v_integrity_status_dashboard AS
SELECT
  component_id,
  component_type,
  chain_health,
  archive_status,
  signature_mode,
  worm_enabled,
  retention_days,
  total_events,
  verified_events,
  CASE
    WHEN total_events > 0 THEN ROUND((verified_events::NUMERIC / total_events::NUMERIC) * 100, 2)
    ELSE 0
  END AS verification_coverage_pct,
  violations_count,
  last_verification_at,
  last_violation_at,
  CASE
    WHEN chain_health >= 95 THEN 'EXCELLENT'
    WHEN chain_health >= 80 THEN 'GOOD'
    WHEN chain_health >= 60 THEN 'FAIR'
    WHEN chain_health >= 40 THEN 'POOR'
    ELSE 'CRITICAL'
  END AS health_status,
  tenant_id
FROM audit_integrity_status
ORDER BY
  chain_health ASC,
  violations_count DESC;

CREATE OR REPLACE VIEW federis_monthly_tenant_costs AS
SELECT
    date_trunc('month', record_date) AS month,
    tenant_id,
    cost_category,
    SUM(amount_inr) AS total_amount_inr,
    SUM(request_count) AS total_requests,
    SUM(total_tokens) AS total_tokens,
    AVG(amount_inr / NULLIF(request_count, 0)) AS avg_cost_per_request
FROM federis_cost_tracking
GROUP BY date_trunc('month', record_date), tenant_id, cost_category;

CREATE MATERIALIZED VIEW federis_metrics_hourly AS
SELECT
    date_trunc('hour', timestamp) AS hour,
    metric_name,
    service_name,
    tenant_id,
    COUNT(*) AS sample_count,
    AVG(value) AS avg_value,
    MIN(value) AS min_value,
    MAX(value) AS max_value,
    PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY value) AS p50_value,
    PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY value) AS p95_value,
    PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY value) AS p99_value,
    STDDEV(value) AS stddev_value
FROM federis_metrics_streams
WHERE timestamp >= CURRENT_TIMESTAMP - INTERVAL '7 days'
GROUP BY date_trunc('hour', timestamp), metric_name, service_name, tenant_id;

CREATE MATERIALIZED VIEW federis_trace_summary AS
SELECT
    trace_id,
    MIN(start_time) AS trace_start,
    MAX(end_time) AS trace_end,
    MAX(end_time) - MIN(start_time) AS total_duration,
    COUNT(*) AS span_count,
    COUNT(*) FILTER (WHERE status_code = 'ERROR') AS error_count,
    ARRAY_AGG(DISTINCT service_name) AS services,
    MAX(CASE WHEN parent_span_id IS NULL THEN operation_name END) AS root_operation,
    (ARRAY_AGG(DISTINCT tenant_id))[1] AS tenant_id
FROM federis_trace_spans
WHERE start_time >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
GROUP BY trace_id;

-- ============================================================================
-- SECTION 4: Fix stored functions referencing the old UUID tenant_id type
-- ============================================================================

-- record_violation: only an internal DECLARE variable type needs to change;
-- the function's own parameter signature is unaffected, so CREATE OR REPLACE
-- is sufficient.
CREATE OR REPLACE FUNCTION record_violation(
    p_job_id UUID,
    p_violation_type TEXT,
    p_event_id UUID,
    p_description TEXT,
    p_severity TEXT DEFAULT 'MEDIUM',
    p_evidence JSONB DEFAULT '{}'::jsonb
)
RETURNS UUID AS $$
DECLARE
    v_violation_id UUID;
    v_tenant_id TEXT;
BEGIN
    -- Get tenant_id from job
    SELECT tenant_id INTO v_tenant_id
    FROM federis_audit_verification_jobs
    WHERE job_id = p_job_id;

    -- Insert violation
    INSERT INTO federis_audit_integrity_violations (
        job_id,
        violation_type,
        event_id,
        description,
        severity,
        evidence,
        tenant_id
    ) VALUES (
        p_job_id,
        p_violation_type,
        p_event_id,
        p_description,
        p_severity,
        p_evidence,
        v_tenant_id
    )
    RETURNING violation_id INTO v_violation_id;

    -- Increment violations counter in job
    UPDATE federis_audit_verification_jobs
    SET
        violations_found = violations_found + 1,
        updated_at = CURRENT_TIMESTAMP
    WHERE job_id = p_job_id;

    RETURN v_violation_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION record_violation IS 'Records an integrity violation and updates job violations counter';

-- start_verification_job: parameter type changes (UUID -> TEXT), so the old
-- overload must be dropped explicitly before recreating with the new signature.
DROP FUNCTION IF EXISTS start_verification_job(UUID, TEXT, UUID);

CREATE OR REPLACE FUNCTION start_verification_job(
  p_job_id UUID,
  p_verification_type TEXT DEFAULT 'FULL',
  p_tenant_id TEXT DEFAULT NULL
)
RETURNS VOID AS $$
BEGIN
  UPDATE audit_verification_jobs
  SET
    status = 'RUNNING',
    started_at = CURRENT_TIMESTAMP,
    verification_type = p_verification_type,
    tenant_id = COALESCE(tenant_id, p_tenant_id),
    updated_at = CURRENT_TIMESTAMP
  WHERE job_id = p_job_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Verification job % not found', p_job_id;
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION start_verification_job IS 'Marks a verification job as RUNNING and records start timestamp';

-- trigger_backup: parameter type changes (UUID -> TEXT), so the old overload
-- must be dropped explicitly before recreating with the new signature.
DROP FUNCTION IF EXISTS trigger_backup(TEXT, TEXT, UUID, UUID, UUID);

CREATE OR REPLACE FUNCTION trigger_backup(
    p_target_type TEXT,
    p_target_identifier TEXT DEFAULT NULL,
    p_schedule_id UUID DEFAULT NULL,
    p_tenant_id TEXT DEFAULT NULL,
    p_initiated_by UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_job_id UUID;
    v_target_record RECORD;
    v_last_backup_time TIMESTAMP WITH TIME ZONE;
    v_backup_type TEXT;
BEGIN
    -- Generate new job ID
    v_job_id := gen_random_uuid();

    -- Determine backup type (full vs incremental)
    v_backup_type := 'full';

    IF p_target_identifier IS NOT NULL THEN
        -- Check for existing backup target
        SELECT * INTO v_target_record
        FROM federis_backup_targets
        WHERE target_identifier = p_target_identifier
          AND target_type = p_target_type::backup_target_type
          AND enabled = true
        LIMIT 1;

        IF FOUND THEN
            -- Get last successful backup time
            SELECT completed_at INTO v_last_backup_time
            FROM federis_backup_jobs
            WHERE target_identifier = p_target_identifier
              AND status = 'completed'
            ORDER BY completed_at DESC
            LIMIT 1;

            -- If backup exists within last 24 hours, do incremental
            IF v_last_backup_time IS NOT NULL AND
               v_last_backup_time > (CURRENT_TIMESTAMP - INTERVAL '24 hours') THEN
                v_backup_type := 'incremental';
            END IF;
        END IF;
    END IF;

    -- Create backup job record
    INSERT INTO federis_backup_jobs (
        job_id,
        target_type,
        target_identifier,
        status,
        started_at,
        schedule_id,
        tenant_id,
        initiated_by,
        metadata
    ) VALUES (
        v_job_id,
        p_target_type::backup_target_type,
        COALESCE(p_target_identifier, p_target_type),
        'pending',
        CURRENT_TIMESTAMP,
        p_schedule_id,
        p_tenant_id,
        p_initiated_by,
        jsonb_build_object(
            'backup_type', v_backup_type,
            'triggered_at', CURRENT_TIMESTAMP
        )
    );

    -- Update backup target statistics
    IF v_target_record.target_id IS NOT NULL THEN
        UPDATE federis_backup_targets
        SET
            total_backups = total_backups + 1,
            updated_at = CURRENT_TIMESTAMP
        WHERE target_id = v_target_record.target_id;
    END IF;

    -- Update schedule last run time
    IF p_schedule_id IS NOT NULL THEN
        UPDATE federis_backup_schedules
        SET
            last_run_at = CURRENT_TIMESTAMP,
            last_job_id = v_job_id,
            updated_at = CURRENT_TIMESTAMP
        WHERE schedule_id = p_schedule_id;
    END IF;

    RETURN v_job_id;
END;
$$;
