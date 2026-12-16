-- Migration: 0069_seed_default_tenant.sql
-- Description: Seed the fallback tenant IDs referenced as code-level defaults across the
--   codebase (employee-directory.ts's "default-system-tenant", chat.ts's
--   "tenant_federis_internal", query-service.ts/policy-engine.ts's "tenant_bankhq", and the
--   demo tenants "tenant_bankhq_demo"/"tenant_home_ministry_demo") as ACTIVE rows.
--   Required before the tenant-validation gate (0070+ / employee-directory.ts
--   validateTenantOrThrow) ships — without this, any login carrying one of these fallback
--   values would be immediately rejected instead of resolving as it does today.
-- Created: 2026-08-20

INSERT INTO federis_tenants (tenant_id, tenant_name, tenant_type, data_residency, max_classification, status)
VALUES
  ('default-system-tenant',        'Default System Tenant',        'ENTERPRISE', 'IN', 'CONFIDENTIAL', 'ACTIVE'),
  ('tenant_federis_internal',      'Federis AI Internal',          'ENTERPRISE', 'IN', 'CONFIDENTIAL', 'ACTIVE'),
  ('tenant_bankhq',                'BankHQ',                       'BANKING',    'IN', 'CONFIDENTIAL', 'ACTIVE'),
  ('tenant_bankhq_demo',           'BankHQ (Demo)',                'BANKING',    'IN', 'CONFIDENTIAL', 'ACTIVE'),
  ('tenant_home_ministry_demo',    'Home Ministry (Demo)',         'GOVERNMENT', 'IN', 'SECRET',       'ACTIVE')
ON CONFLICT (tenant_id) DO NOTHING;
