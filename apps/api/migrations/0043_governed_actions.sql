CREATE TABLE IF NOT EXISTS federis_governed_action_definitions (
  action_id                    TEXT NOT NULL,
  tenant_id                    TEXT NOT NULL,
  display_name                 TEXT NOT NULL,
  description                  TEXT NOT NULL,
  risk_tier                    TEXT NOT NULL CHECK (risk_tier IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  executor_ref                 TEXT NOT NULL,
  allowed_roles                TEXT[] NOT NULL,
  approval_roles               TEXT[] NOT NULL DEFAULT '{}',
  approvals_required           INTEGER NOT NULL DEFAULT 0 CHECK (approvals_required BETWEEN 0 AND 3),
  parameter_rules              JSONB NOT NULL DEFAULT '{}',
  allow_additional_parameters  BOOLEAN NOT NULL DEFAULT FALSE,
  execution_enabled            BOOLEAN NOT NULL DEFAULT TRUE,
  timeout_ms                   INTEGER NOT NULL DEFAULT 30000 CHECK (timeout_ms BETWEEN 100 AND 300000),
  created_by                   TEXT NOT NULL,
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, action_id)
);

CREATE TABLE IF NOT EXISTS federis_governed_action_requests (
  request_id          TEXT NOT NULL,
  tenant_id           TEXT NOT NULL,
  action_id           TEXT NOT NULL,
  requester_user_id   TEXT NOT NULL,
  requester_roles     TEXT[] NOT NULL,
  purpose              TEXT NOT NULL,
  parameters           JSONB NOT NULL,
  parameter_hash       TEXT NOT NULL,
  idempotency_key      TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN (
                         'PENDING_APPROVAL','READY','EXECUTING','SUCCEEDED','FAILED',
                         'REJECTED','BLOCKED','EXPIRED')),
  approvals_required  INTEGER NOT NULL CHECK (approvals_required BETWEEN 0 AND 3),
  policy_reasons       TEXT[] NOT NULL DEFAULT '{}',
  requested_at         TIMESTAMPTZ NOT NULL,
  expires_at           TIMESTAMPTZ NOT NULL,
  updated_at           TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, request_id),
  UNIQUE (tenant_id, action_id, idempotency_key),
  FOREIGN KEY (tenant_id, action_id)
    REFERENCES federis_governed_action_definitions(tenant_id, action_id)
);

CREATE INDEX IF NOT EXISTS idx_governed_action_requests_status
  ON federis_governed_action_requests(tenant_id, status, requested_at DESC);

CREATE TABLE IF NOT EXISTS federis_governed_action_approvals (
  approval_id       TEXT NOT NULL,
  tenant_id         TEXT NOT NULL,
  request_id        TEXT NOT NULL,
  approver_user_id  TEXT NOT NULL,
  decision          TEXT NOT NULL CHECK (decision IN ('APPROVED','REJECTED')),
  reason             TEXT NOT NULL,
  decided_at         TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, approval_id),
  UNIQUE (tenant_id, request_id, approver_user_id),
  FOREIGN KEY (tenant_id, request_id)
    REFERENCES federis_governed_action_requests(tenant_id, request_id)
);

CREATE TABLE IF NOT EXISTS federis_governed_action_receipts (
  receipt_id             TEXT NOT NULL,
  tenant_id              TEXT NOT NULL,
  request_id             TEXT NOT NULL,
  action_id              TEXT NOT NULL,
  executor_ref           TEXT NOT NULL,
  outcome                TEXT NOT NULL CHECK (outcome IN ('SUCCEEDED','FAILED')),
  parameter_hash         TEXT NOT NULL,
  downstream_receipt_id  TEXT,
  result_metadata        JSONB NOT NULL DEFAULT '{}',
  started_at             TIMESTAMPTZ NOT NULL,
  finished_at            TIMESTAMPTZ NOT NULL,
  duration_ms            INTEGER NOT NULL CHECK (duration_ms >= 0),
  error_code             TEXT,
  error_message          TEXT,
  PRIMARY KEY (tenant_id, receipt_id),
  UNIQUE (tenant_id, request_id),
  FOREIGN KEY (tenant_id, request_id)
    REFERENCES federis_governed_action_requests(tenant_id, request_id)
);

CREATE TABLE IF NOT EXISTS federis_governed_action_control_state (
  tenant_id          TEXT PRIMARY KEY,
  execution_enabled  BOOLEAN NOT NULL DEFAULT TRUE,
  reason             TEXT NOT NULL,
  changed_by         TEXT NOT NULL,
  changed_at         TIMESTAMPTZ NOT NULL
);

ALTER TABLE federis_governed_action_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_governed_action_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_governed_action_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_governed_action_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_governed_action_control_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS governed_action_definitions_tenant_isolation ON federis_governed_action_definitions;
CREATE POLICY governed_action_definitions_tenant_isolation
  ON federis_governed_action_definitions
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS governed_action_requests_tenant_isolation ON federis_governed_action_requests;
CREATE POLICY governed_action_requests_tenant_isolation
  ON federis_governed_action_requests
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS governed_action_approvals_tenant_isolation ON federis_governed_action_approvals;
CREATE POLICY governed_action_approvals_tenant_isolation
  ON federis_governed_action_approvals
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS governed_action_receipts_tenant_isolation ON federis_governed_action_receipts;
CREATE POLICY governed_action_receipts_tenant_isolation
  ON federis_governed_action_receipts
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS governed_action_control_tenant_isolation ON federis_governed_action_control_state;
CREATE POLICY governed_action_control_tenant_isolation
  ON federis_governed_action_control_state
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_governed_action_definitions IS
  'Provider-neutral governed action registry. Executors remain separately deployable adapters.';
COMMENT ON TABLE federis_governed_action_requests IS
  'Purpose-bound, idempotent action requests evaluated before any downstream execution.';
COMMENT ON TABLE federis_governed_action_receipts IS
  'Execution receipts that correlate authorised requests with downstream outcomes without duplicating raw sensitive parameters.';
COMMENT ON TABLE federis_governed_action_control_state IS
  'Tenant-wide fail-closed action execution kill switch.';
