-- Ensure every provisioned employee department has an explicit, tenant-scoped
-- quota. This keeps quota enforcement active without turning a missing setup
-- record into a blanket denial of all governed AI requests.

WITH directory_departments AS (
  SELECT DISTINCT tenant_id, department
    FROM federis_employee_ai_users
   WHERE status = 'ACTIVE'
     AND tenant_id IS NOT NULL
     AND btrim(tenant_id) <> ''
     AND btrim(department) <> ''
)
INSERT INTO federis_departments (
  dept_id, tenant_id, name, code, head_name, status
)
SELECT
  'dept-' || substr(md5('federis:' || tenant_id || ':' || department), 1, 24),
  tenant_id,
  department,
  trim(both '-' FROM lower(regexp_replace(department, '[^a-zA-Z0-9]+', '-', 'g'))),
  'Owner assignment pending',
  'ACTIVE'
FROM directory_departments
ON CONFLICT (tenant_id, code) DO NOTHING;

-- federis_department_quotas was later merged into federis_departments
-- directly (0075_merge_department_quotas.sql dropped the table once its
-- columns/data were migrated, and federis_departments already gets sane
-- quota-column defaults there) — guard this insert, split out of the CTE
-- above, so a replay against an already-merged database doesn't fail with
-- "relation does not exist" instead of the plain, unconditional insert
-- this originally was.
DO $$
BEGIN
  IF to_regclass('federis_department_quotas') IS NOT NULL THEN
    INSERT INTO federis_department_quotas (
      tenant_id,
      dept_id,
      token_budget_monthly,
      max_concurrent_users,
      gpu_share_percent,
      gpu_mig_slices,
      gpu_priority_class,
      gpu_burst_limit
    )
    SELECT DISTINCT
      users.tenant_id,
      departments.dept_id,
      10000000,
      50,
      0,
      0,
      'BEST_EFFORT',
      0
    FROM federis_employee_ai_users AS users
    JOIN federis_departments AS departments
      ON departments.tenant_id = users.tenant_id
     AND departments.name = users.department
    WHERE users.status = 'ACTIVE'
      AND users.tenant_id IS NOT NULL
      AND btrim(users.tenant_id) <> ''
      AND btrim(users.department) <> ''
    ON CONFLICT DO NOTHING;
  END IF;
END $$;
