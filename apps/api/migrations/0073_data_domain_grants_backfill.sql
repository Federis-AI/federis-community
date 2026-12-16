-- Migration: 0073_data_domain_grants_backfill.sql
-- Description: Backfill federis_user_data_domains from the legacy
--   allowed_data_domains jsonb column on federis_employee_ai_users, so every
--   grant a user already effectively has continues to work identically once
--   admin-managed grants (data-domain-admin.ts) become the primary way to
--   change entitlements going forward. Unlike migration 0068's workspace
--   backfill, this does NOT grandfather every user into every domain in
--   their tenant — data-domain enforcement's default-deny behavior isn't
--   changing here, only *how* a grant gets recorded, so a straight 1:1
--   backfill of existing grants is correct and sufficient.
-- Created: 2026-08-24

INSERT INTO federis_user_data_domains (tenant_id, user_id, domain_id, granted_by, granted_at)
SELECT DISTINCT
  u.tenant_id,
  u.user_id,
  dd.value,
  'migration-0073-backfill',
  NOW()
FROM federis_employee_ai_users u,
     jsonb_array_elements_text(u.allowed_data_domains) AS dd(value)
WHERE jsonb_array_length(u.allowed_data_domains) > 0
  AND u.tenant_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM federis_data_domains fdd
    WHERE fdd.domain_id = dd.value AND fdd.tenant_id = u.tenant_id
  )
ON CONFLICT DO NOTHING;
