-- Migration: 0068_workspace_backfill.sql
-- Description: Backfill federis_workspaces with one row per distinct legacy workspace
--   string already referenced by federis_workflows.workspace / federis_data_connectors.workspace,
--   reusing the literal string as the new workspace_id so every existing reference keeps
--   resolving without a second rewrite pass. Also backfills the federis_user_workspaces
--   junction from federis_employee_ai_users.workspace_ids (a no-op today since that column
--   is currently always '[]', but future-proofs any tenant that has manually populated it).
-- Created: 2026-08-20

-- One workspace row per distinct (tenant, workspace) pair referenced by workflows.
INSERT INTO federis_workspaces (workspace_id, tenant_id, name, code, status, created_at, updated_at)
SELECT DISTINCT
  w.workspace,
  w.tenant,
  initcap(replace(replace(w.workspace, 'workspace_', ''), '_', ' ')),
  replace(w.workspace, 'workspace_', ''),
  'ACTIVE',
  NOW(),
  NOW()
FROM federis_workflows w
WHERE w.workspace IS NOT NULL AND w.tenant IS NOT NULL
ON CONFLICT (workspace_id) DO NOTHING;

-- Same for data connectors — some tenants may reference a workspace only via a
-- connector, never a workflow.
INSERT INTO federis_workspaces (workspace_id, tenant_id, name, code, status, created_at, updated_at)
SELECT DISTINCT
  c.workspace,
  c.tenant,
  initcap(replace(replace(c.workspace, 'workspace_', ''), '_', ' ')),
  replace(c.workspace, 'workspace_', ''),
  'ACTIVE',
  NOW(),
  NOW()
FROM federis_data_connectors c
WHERE c.workspace IS NOT NULL AND c.tenant IS NOT NULL
ON CONFLICT (workspace_id) DO NOTHING;

-- Backfill the many-to-many junction from the (currently unused) workspace_ids
-- jsonb array on the employee directory, where present.
INSERT INTO federis_user_workspaces (tenant_id, user_id, workspace_id, granted_by, granted_at)
SELECT DISTINCT
  u.tenant_id,
  u.user_id,
  ws.value,
  'migration-0068-backfill',
  NOW()
FROM federis_employee_ai_users u,
     jsonb_array_elements_text(u.workspace_ids) AS ws(value)
WHERE jsonb_array_length(u.workspace_ids) > 0
  AND EXISTS (
    SELECT 1 FROM federis_workspaces fw
    WHERE fw.workspace_id = ws.value AND fw.tenant_id = u.tenant_id
  )
ON CONFLICT DO NOTHING;

-- Grandfather grant: every currently-ACTIVE employee gets membership in every
-- backfilled workspace within their own tenant. This is required before
-- userCanExecuteWorkflow's "no workspaceIds -> implicit allow" fallback can
-- be safely flipped to deny-by-default (see admin.ts) — without this,
-- existing users with an empty workspace_ids array would be locked out of
-- workflows/connectors they could already run, the moment that flip ships.
-- One-time, coarse-grained by design: it grants tenant-wide access rather
-- than trying to reconstruct which specific workspace each user historically
-- touched, since no per-user execution history is available to derive that.
INSERT INTO federis_user_workspaces (tenant_id, user_id, workspace_id, granted_by, granted_at)
SELECT DISTINCT
  u.tenant_id,
  u.user_id,
  fw.workspace_id,
  'migration-0068-grandfather-grant',
  NOW()
FROM federis_employee_ai_users u
JOIN federis_workspaces fw ON fw.tenant_id = u.tenant_id
WHERE u.status = 'ACTIVE'
ON CONFLICT DO NOTHING;
