-- Migration: 0135_employee_directory_rmcb_admin.sql
-- Description: The employee directory accepts the RMCB admin role
--   (RMCB_ADMIN), which the Users console can now assign. Re-runnable.
-- Created: 2026-10-20

ALTER TABLE federis_employee_ai_users DROP CONSTRAINT IF EXISTS federis_employee_ai_users_role_check;
ALTER TABLE federis_employee_ai_users ADD CONSTRAINT federis_employee_ai_users_role_check
  CHECK (role IN ('ANALYST_L2', 'COMMANDER_OPS', 'POLICY_ADMIN', 'AUDIT_OFFICER', 'INTELLIGENCE_REVIEWER', 'RMCB_ADMIN'));
