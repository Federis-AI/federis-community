-- Row-level-security policies that cast the session's tenant/user setting
-- to uuid (0017 and the model-approval policies) broke for real traffic:
--   * tenant and user ids aren't all uuids ("federis-bank", "analyst"), and
--     `'federis-bank'::uuid` raises instead of simply not matching;
--   * on a pooled connection, after any transaction-local set_config the
--     setting reads '' — and `''::uuid` raises ("invalid input syntax for
--     type uuid"), failing unrelated queries such as the SSO domain check
--     at login.
-- Compared as text instead, with an unset/empty setting matching nothing.
-- Same commands, same (public) roles, same meaning for uuid ids.

DROP POLICY IF EXISTS sso_configs_access ON federis_sso_configurations;
CREATE POLICY sso_configs_access ON federis_sso_configurations
  USING (tenant_id IS NULL OR tenant_id::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

DROP POLICY IF EXISTS sso_sync_logs_access ON federis_sso_sync_logs;
CREATE POLICY sso_sync_logs_access ON federis_sso_sync_logs
  USING (config_id IN (
    SELECT config_id FROM federis_sso_configurations
     WHERE tenant_id IS NULL OR tenant_id::text = NULLIF(current_setting('app.current_tenant_id', true), '')
  ));

DROP POLICY IF EXISTS model_approvals_own_update ON federis_model_approvals;
CREATE POLICY model_approvals_own_update ON federis_model_approvals
  FOR UPDATE
  USING (
    tenant_id = current_setting('app.current_tenant_id', true)
    AND approver_id::text = NULLIF(current_setting('app.current_user_id', true), '')
  );

DROP POLICY IF EXISTS model_approvals_tenant_insert ON federis_model_approvals;
CREATE POLICY model_approvals_tenant_insert ON federis_model_approvals
  FOR INSERT
  WITH CHECK (
    tenant_id = current_setting('app.current_tenant_id', true)
    AND approver_id::text = NULLIF(current_setting('app.current_user_id', true), '')
  );
