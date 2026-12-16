-- Migration: 0013_department_quotas.sql
-- Description: Department and user-level quota/rate-limit enforcement for the Federis AI platform
-- Created: 2026-07-16

-- ============================================================================
-- EXTENSIONS
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- TABLE: federis_departments
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_departments (
  dept_id        TEXT NOT NULL,
  tenant_id      TEXT NOT NULL,
  name           TEXT NOT NULL,
  code           TEXT NOT NULL,           -- slug like "retail-banking"
  head_name      TEXT NOT NULL,
  parent_dept_id TEXT REFERENCES federis_departments(dept_id),
  cost_center    TEXT,
  status         TEXT NOT NULL DEFAULT 'ACTIVE'
                   CHECK (status IN ('ACTIVE', 'SUSPENDED', 'ARCHIVED')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (dept_id),
  UNIQUE (tenant_id, code)
);

CREATE INDEX IF NOT EXISTS idx_departments_tenant
  ON federis_departments(tenant_id);

COMMENT ON TABLE federis_departments IS
  'Organisational departments within a tenant. Supports hierarchical structure via parent_dept_id. '
  'Each department has a unique slug (code) per tenant and a lifecycle status.';

COMMENT ON COLUMN federis_departments.dept_id        IS 'Opaque primary key — caller-supplied UUID string.';
COMMENT ON COLUMN federis_departments.tenant_id      IS 'Owning tenant. Used for RLS enforcement.';
COMMENT ON COLUMN federis_departments.code           IS 'URL-safe slug unique within the tenant, e.g. "retail-banking".';
COMMENT ON COLUMN federis_departments.parent_dept_id IS 'Self-referential FK enabling a tree hierarchy; NULL = root department.';
COMMENT ON COLUMN federis_departments.cost_center    IS 'Optional finance/ERP cost-centre code for chargeback.';
COMMENT ON COLUMN federis_departments.status         IS 'ACTIVE (normal), SUSPENDED (blocked from AI requests), ARCHIVED (soft-deleted).';

-- ============================================================================
-- TABLE: federis_department_quotas
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_department_quotas (
  tenant_id                 TEXT NOT NULL,
  dept_id                   TEXT NOT NULL REFERENCES federis_departments(dept_id),
  -- Token budget
  token_budget_monthly      BIGINT NOT NULL DEFAULT 0,  -- 0 = unlimited
  -- Request rate limits
  rate_limit_rpm            INTEGER,        -- max requests per minute (NULL = no limit)
  rate_limit_tokens_per_min INTEGER,        -- max tokens consumed per minute (NULL = no limit)
  -- Concurrency limits
  max_concurrent_requests   INTEGER,        -- max simultaneous in-flight requests (NULL = no limit)
  max_concurrent_users      INTEGER NOT NULL DEFAULT 50,
  -- GPU quota
  gpu_share_percent         NUMERIC(5,2) NOT NULL DEFAULT 0,
  gpu_mig_slices            INTEGER NOT NULL DEFAULT 0,
  gpu_priority_class        TEXT NOT NULL DEFAULT 'BEST_EFFORT'
                              CHECK (gpu_priority_class IN ('GUARANTEED', 'BURSTABLE', 'BEST_EFFORT')),
  gpu_burst_limit           INTEGER NOT NULL DEFAULT 0,
  -- Effective time window for scheduled quota enforcement
  effective_from            TIMESTAMPTZ,
  effective_until           TIMESTAMPTZ,
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, dept_id)
);

-- Existing production deployments may have a quota table created by the GPU
-- allocation module with dept_id as the primary key. Keep the upgrade additive
-- so the quota/rate-limit UI can use the richer fields without rebuilding data.
ALTER TABLE federis_department_quotas ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_department_quotas ADD COLUMN IF NOT EXISTS gpu_share_percent NUMERIC(5,2) NOT NULL DEFAULT 0;
ALTER TABLE federis_department_quotas ADD COLUMN IF NOT EXISTS effective_from TIMESTAMPTZ;
ALTER TABLE federis_department_quotas ADD COLUMN IF NOT EXISTS effective_until TIMESTAMPTZ;

COMMENT ON TABLE federis_department_quotas IS
  'Quota and rate-limit policy per department. One row per department. '
  'All NULL rate-limit columns mean "no limit enforced". '
  'token_budget_monthly = 0 also means unlimited.';

COMMENT ON COLUMN federis_department_quotas.token_budget_monthly      IS 'Monthly token ceiling for the department. 0 = unlimited.';
COMMENT ON COLUMN federis_department_quotas.rate_limit_rpm            IS 'Max AI requests per minute across the whole department. NULL = no limit.';
COMMENT ON COLUMN federis_department_quotas.rate_limit_tokens_per_min IS 'Max tokens consumed per minute across the whole department. NULL = no limit.';
COMMENT ON COLUMN federis_department_quotas.max_concurrent_requests   IS 'Max simultaneous in-flight AI requests for the department. NULL = no limit.';
COMMENT ON COLUMN federis_department_quotas.max_concurrent_users      IS 'Max number of distinct users allowed to be active concurrently.';
COMMENT ON COLUMN federis_department_quotas.gpu_share_percent         IS 'Guaranteed GPU share as a percentage of total cluster GPU capacity.';
COMMENT ON COLUMN federis_department_quotas.gpu_mig_slices            IS 'Number of MIG (Multi-Instance GPU) slices allocated to this department.';
COMMENT ON COLUMN federis_department_quotas.gpu_priority_class        IS 'Scheduling priority: GUARANTEED > BURSTABLE > BEST_EFFORT.';
COMMENT ON COLUMN federis_department_quotas.gpu_burst_limit           IS 'Max additional GPU slices permitted during burst above the guaranteed share.';
COMMENT ON COLUMN federis_department_quotas.effective_from            IS 'Quota takes effect at this time; NULL = immediately.';
COMMENT ON COLUMN federis_department_quotas.effective_until           IS 'Quota expires at this time; NULL = no expiry.';

-- ============================================================================
-- TABLE: federis_user_quotas
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_user_quotas (
  tenant_id                 TEXT NOT NULL,
  user_id                   TEXT NOT NULL,
  -- Token budget override (NULL = inherit from department)
  token_budget_monthly      BIGINT,
  -- Rate limit overrides (NULL = inherit from department)
  rate_limit_rpm            INTEGER,
  rate_limit_tokens_per_min INTEGER,
  max_concurrent_requests   INTEGER,
  -- Hard kill switch: FALSE blocks all AI requests for this user regardless of quota
  requests_enabled          BOOLEAN NOT NULL DEFAULT TRUE,
  -- Audit metadata
  reason                    TEXT,
  set_by                    TEXT,
  effective_from            TIMESTAMPTZ,
  effective_until           TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_user_quotas_tenant
  ON federis_user_quotas(tenant_id);

COMMENT ON TABLE federis_user_quotas IS
  'Per-user quota overrides. When a row exists for a user, its non-NULL fields take precedence over '
  'the parent department quota. requests_enabled = FALSE is a hard kill switch that blocks all AI '
  'requests for the user regardless of any other quota setting.';

COMMENT ON COLUMN federis_user_quotas.token_budget_monthly      IS 'Monthly token ceiling for this user. NULL = inherit from department.';
COMMENT ON COLUMN federis_user_quotas.rate_limit_rpm            IS 'Per-user max requests per minute. NULL = inherit from department.';
COMMENT ON COLUMN federis_user_quotas.rate_limit_tokens_per_min IS 'Per-user max tokens per minute. NULL = inherit from department.';
COMMENT ON COLUMN federis_user_quotas.max_concurrent_requests   IS 'Per-user max simultaneous in-flight requests. NULL = inherit from department.';
COMMENT ON COLUMN federis_user_quotas.requests_enabled          IS 'Hard kill switch. FALSE prevents all AI requests for this user.';
COMMENT ON COLUMN federis_user_quotas.reason                    IS 'Human-readable reason for the override (e.g. "compliance hold").';
COMMENT ON COLUMN federis_user_quotas.set_by                    IS 'actor_id of the admin who last modified this row.';

-- ============================================================================
-- TABLE: federis_department_usage
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_department_usage (
  usage_id           TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id          TEXT NOT NULL,
  dept_id            TEXT NOT NULL REFERENCES federis_departments(dept_id),
  period_start       DATE NOT NULL,
  period_end         DATE NOT NULL,
  tokens_consumed    BIGINT NOT NULL DEFAULT 0,
  tokens_budget      BIGINT NOT NULL DEFAULT 0,
  api_calls          BIGINT NOT NULL DEFAULT 0,
  gpu_hours_consumed NUMERIC(10,4) NOT NULL DEFAULT 0,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (usage_id),
  UNIQUE (dept_id, period_start)
);

CREATE INDEX IF NOT EXISTS idx_dept_usage_tenant_period
  ON federis_department_usage(tenant_id, period_start);

COMMENT ON TABLE federis_department_usage IS
  'Monthly rolling usage summary per department. One row per (dept_id, period_start) calendar month. '
  'Written asynchronously by the usage-aggregation job; not in the hot request path.';

COMMENT ON COLUMN federis_department_usage.period_start       IS 'First day of the billing/quota month (e.g. 2026-07-01).';
COMMENT ON COLUMN federis_department_usage.period_end         IS 'Last day of the billing/quota month (e.g. 2026-07-31).';
COMMENT ON COLUMN federis_department_usage.tokens_consumed    IS 'Total tokens consumed (input + output) across all users in the period.';
COMMENT ON COLUMN federis_department_usage.tokens_budget      IS 'Snapshot of token_budget_monthly at the time of last update.';
COMMENT ON COLUMN federis_department_usage.api_calls          IS 'Total number of AI API calls made in the period.';
COMMENT ON COLUMN federis_department_usage.gpu_hours_consumed IS 'Total GPU-hours consumed by this department in the period.';

-- ============================================================================
-- TABLE: federis_user_usage
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_user_usage (
  tenant_id             TEXT NOT NULL,
  user_id               TEXT NOT NULL,
  usage_date            DATE NOT NULL DEFAULT CURRENT_DATE,
  tokens_consumed_day   BIGINT NOT NULL DEFAULT 0,
  requests_day          INTEGER NOT NULL DEFAULT 0,
  tokens_consumed_month BIGINT NOT NULL DEFAULT 0,
  requests_month        INTEGER NOT NULL DEFAULT 0,
  last_request_at       TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id, usage_date)
);

CREATE INDEX IF NOT EXISTS idx_user_usage_tenant_date
  ON federis_user_usage(tenant_id, usage_date);

COMMENT ON TABLE federis_user_usage IS
  'Rolling daily and monthly usage counters per user. Used by the in-process rate limiter for '
  'enforcement decisions. Rows are upserted asynchronously after each request completes so the '
  'counters are eventually consistent — not used for synchronous budget reservation (see '
  'federis_token_budget_reservations for that).';

COMMENT ON COLUMN federis_user_usage.usage_date            IS 'Calendar date this row represents. One row per user per day.';
COMMENT ON COLUMN federis_user_usage.tokens_consumed_day   IS 'Total tokens consumed by this user on usage_date.';
COMMENT ON COLUMN federis_user_usage.requests_day          IS 'Total AI requests made by this user on usage_date.';
COMMENT ON COLUMN federis_user_usage.tokens_consumed_month IS 'Cumulative tokens consumed in the calendar month containing usage_date.';
COMMENT ON COLUMN federis_user_usage.requests_month        IS 'Cumulative AI requests made in the calendar month containing usage_date.';
COMMENT ON COLUMN federis_user_usage.last_request_at       IS 'Timestamp of the most recent request from this user (any date).';

-- ============================================================================
-- TABLE: federis_token_budget_reservations
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_token_budget_reservations (
  reservation_id   TEXT NOT NULL,
  tenant_id        TEXT NOT NULL,
  dept_id          TEXT NOT NULL,
  request_id       TEXT NOT NULL,
  user_id          TEXT NOT NULL,
  period_start     DATE NOT NULL,
  estimated_tokens INTEGER NOT NULL,
  actual_tokens    INTEGER,
  status           TEXT NOT NULL DEFAULT 'RESERVED'
                     CHECK (status IN ('RESERVED', 'FINALIZED', 'CANCELLED')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finalized_at     TIMESTAMPTZ,
  PRIMARY KEY (reservation_id)
);

CREATE INDEX IF NOT EXISTS idx_tbr_tenant_dept_period
  ON federis_token_budget_reservations(tenant_id, dept_id, period_start);

CREATE INDEX IF NOT EXISTS idx_tbr_request
  ON federis_token_budget_reservations(request_id);

COMMENT ON TABLE federis_token_budget_reservations IS
  'In-flight token budget reservation ledger. Before dispatching an AI request the application '
  'inserts a RESERVED row with an estimated token count. On completion the row is updated to '
  'FINALIZED with the actual token count (or CANCELLED on error/timeout). The sum of RESERVED '
  'rows for a dept/period is counted against the monthly budget to provide atomic over-budget '
  'protection without requiring a table scan of federis_department_usage on every request.';

COMMENT ON COLUMN federis_token_budget_reservations.reservation_id   IS 'Caller-supplied opaque ID (UUID string).';
COMMENT ON COLUMN federis_token_budget_reservations.request_id       IS 'Correlation ID of the AI request that created this reservation.';
COMMENT ON COLUMN federis_token_budget_reservations.estimated_tokens IS 'Pre-flight estimate of tokens this request will consume.';
COMMENT ON COLUMN federis_token_budget_reservations.actual_tokens    IS 'Actual tokens consumed; populated on FINALIZED, NULL otherwise.';
COMMENT ON COLUMN federis_token_budget_reservations.status           IS 'RESERVED = in-flight, FINALIZED = completed, CANCELLED = abandoned.';
COMMENT ON COLUMN federis_token_budget_reservations.finalized_at     IS 'Timestamp when the reservation was closed (FINALIZED or CANCELLED).';

-- ============================================================================
-- TABLE: federis_department_audit_log
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_department_audit_log (
  event_id   TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id  TEXT NOT NULL,
  dept_id    TEXT,
  user_id    TEXT,
  actor_id   TEXT NOT NULL,
  action     TEXT NOT NULL,
    -- Recognised values: CREATED, UPDATED, ARCHIVED, QUOTA_UPDATED,
    --                    USER_QUOTA_SET, USER_QUOTA_CLEARED, RATE_LIMIT_EXCEEDED
  details    JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id)
);

ALTER TABLE federis_department_audit_log ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default-system-tenant';
ALTER TABLE federis_department_audit_log ADD COLUMN IF NOT EXISTS user_id TEXT;

CREATE INDEX IF NOT EXISTS idx_dept_audit_tenant_created
  ON federis_department_audit_log(tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_dept_audit_dept
  ON federis_department_audit_log(dept_id, created_at DESC)
  WHERE dept_id IS NOT NULL;

COMMENT ON TABLE federis_department_audit_log IS
  'Immutable append-only audit trail for all quota and department lifecycle changes. '
  'Never update or delete rows in this table. '
  'The details JSONB column carries before/after state and any other event-specific payload.';

COMMENT ON COLUMN federis_department_audit_log.event_id  IS 'Auto-generated UUID; unique event identifier.';
COMMENT ON COLUMN federis_department_audit_log.dept_id   IS 'Affected department, if applicable. NULL for tenant-scoped or user-only events.';
COMMENT ON COLUMN federis_department_audit_log.user_id   IS 'Affected user, if applicable (e.g. USER_QUOTA_SET). NULL for department-only events.';
COMMENT ON COLUMN federis_department_audit_log.actor_id  IS 'Identity of the admin or service that caused the event.';
COMMENT ON COLUMN federis_department_audit_log.action    IS 'Event type: CREATED | UPDATED | ARCHIVED | QUOTA_UPDATED | USER_QUOTA_SET | USER_QUOTA_CLEARED | RATE_LIMIT_EXCEEDED.';
COMMENT ON COLUMN federis_department_audit_log.details   IS 'Arbitrary JSONB payload — typically {before:{...}, after:{...}} for mutations.';

-- ============================================================================
-- ROW-LEVEL SECURITY
-- ============================================================================
-- The application sets the current tenant for every transaction via:
--   SELECT set_config('app.current_tenant_id', $tenant_id, true);
-- The boolean `true` scopes the setting to the current transaction only.
-- Superuser and application-role connections that bypass RLS must set this
-- variable before performing any DML to avoid accidental cross-tenant leakage.
-- ============================================================================

ALTER TABLE federis_departments              ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_department_quotas        ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_user_quotas              ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_department_usage         ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_user_usage               ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_token_budget_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_department_audit_log     ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON federis_departments;
CREATE POLICY tenant_isolation ON federis_departments
  USING (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON federis_department_quotas;
CREATE POLICY tenant_isolation ON federis_department_quotas
  USING (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON federis_user_quotas;
CREATE POLICY tenant_isolation ON federis_user_quotas
  USING (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON federis_department_usage;
CREATE POLICY tenant_isolation ON federis_department_usage
  USING (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON federis_user_usage;
CREATE POLICY tenant_isolation ON federis_user_usage
  USING (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON federis_token_budget_reservations;
CREATE POLICY tenant_isolation ON federis_token_budget_reservations
  USING (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON federis_department_audit_log;
CREATE POLICY tenant_isolation ON federis_department_audit_log
  USING (tenant_id = current_setting('app.current_tenant_id', true));
