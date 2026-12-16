-- Migration 0008: Source Trust Workflow
-- Implements quarantine, approval, rejection, and revocation for document sources

-- ====================================================================
-- 0. Create Document Sources Table (if not exists)
-- ====================================================================

CREATE TABLE IF NOT EXISTS federis_document_sources (
  source_id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  title TEXT NOT NULL,
  description TEXT,
  source_type TEXT NOT NULL,
  registration_status TEXT NOT NULL DEFAULT 'REGISTERED',
  tenant_id TEXT,
  registered_by TEXT NOT NULL,
  registered_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT federis_document_sources_source_type_check
    CHECK (source_type IN ('RADAR_REPORT', 'INTELLIGENCE_NOTE', 'POLICY_CIRCULAR', 'INCIDENT_SUMMARY', 'MISSION_NOTE', 'INTERNAL_REVIEW_MEMO', 'PARTNER_FEED')),
  CONSTRAINT federis_document_sources_status_check
    CHECK (registration_status IN ('REGISTERED', 'INDEXED', 'FAILED'))
);

CREATE INDEX IF NOT EXISTS idx_document_sources_tenant
  ON federis_document_sources(tenant_id);

CREATE INDEX IF NOT EXISTS idx_document_sources_registered_at
  ON federis_document_sources(registered_at DESC);

COMMENT ON TABLE federis_document_sources IS 'Document source registrations for retrieval system';

-- ====================================================================
-- 1. Add Trust Columns to Document Sources
-- ====================================================================

ALTER TABLE federis_document_sources
ADD COLUMN IF NOT EXISTS trust_status TEXT NOT NULL DEFAULT 'PENDING'
  CHECK (trust_status IN ('PENDING', 'QUARANTINED', 'REVIEWED', 'APPROVED', 'REJECTED', 'REVOKED')),
ADD COLUMN IF NOT EXISTS trust_score NUMERIC(3,2) DEFAULT 0.5
  CHECK (trust_score >= 0.0 AND trust_score <= 1.0),
ADD COLUMN IF NOT EXISTS risk_level TEXT DEFAULT 'MEDIUM'
  CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
ADD COLUMN IF NOT EXISTS reviewer_id TEXT,
ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP,
ADD COLUMN IF NOT EXISTS approval_at TIMESTAMP,
ADD COLUMN IF NOT EXISTS quarantine_reason TEXT,
ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
ADD COLUMN IF NOT EXISTS revocation_reason TEXT,
ADD COLUMN IF NOT EXISTS requires_maker_checker BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS approval_count INTEGER NOT NULL DEFAULT 0;

-- Create indexes for trust workflow queries
CREATE INDEX IF NOT EXISTS idx_document_sources_trust_status
  ON federis_document_sources(trust_status);

CREATE INDEX IF NOT EXISTS idx_document_sources_risk_level
  ON federis_document_sources(risk_level);

CREATE INDEX IF NOT EXISTS idx_document_sources_reviewer
  ON federis_document_sources(reviewer_id);

CREATE INDEX IF NOT EXISTS idx_document_sources_trust_tenant
  ON federis_document_sources(tenant_id, trust_status);

COMMENT ON COLUMN federis_document_sources.trust_status IS 'Current trust status in workflow: PENDING → QUARANTINED → REVIEWED → APPROVED/REJECTED/REVOKED';
COMMENT ON COLUMN federis_document_sources.trust_score IS 'Calculated trust score from 0.0 (untrusted) to 1.0 (fully trusted)';
COMMENT ON COLUMN federis_document_sources.risk_level IS 'Risk assessment: LOW, MEDIUM, HIGH, CRITICAL';
COMMENT ON COLUMN federis_document_sources.requires_maker_checker IS 'If true, requires 2 independent approvals (HIGH/CRITICAL sources)';

-- ====================================================================
-- 2. Create Source Trust Transitions Table (Audit Trail)
-- ====================================================================

CREATE TABLE IF NOT EXISTS federis_source_trust_transitions (
  transition_id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  source_id TEXT NOT NULL REFERENCES federis_document_sources(source_id) ON DELETE CASCADE,
  from_status TEXT NOT NULL
    CHECK (from_status IN ('PENDING', 'QUARANTINED', 'REVIEWED', 'APPROVED', 'REJECTED', 'REVOKED')),
  to_status TEXT NOT NULL
    CHECK (to_status IN ('PENDING', 'QUARANTINED', 'REVIEWED', 'APPROVED', 'REJECTED', 'REVOKED')),
  reviewer_id TEXT NOT NULL,
  reviewer_role TEXT,
  reason TEXT,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP NOT NULL DEFAULT now(),
  tenant_id TEXT REFERENCES federis_tenants(tenant_id)
);

CREATE INDEX IF NOT EXISTS idx_trust_transitions_source
  ON federis_source_trust_transitions(source_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_trust_transitions_reviewer
  ON federis_source_trust_transitions(reviewer_id);

CREATE INDEX IF NOT EXISTS idx_trust_transitions_status
  ON federis_source_trust_transitions(to_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_trust_transitions_tenant
  ON federis_source_trust_transitions(tenant_id);

COMMENT ON TABLE federis_source_trust_transitions IS 'Audit trail for all source trust status changes';

-- ====================================================================
-- 3. Valid State Transitions Function
-- ====================================================================

CREATE OR REPLACE FUNCTION is_valid_trust_transition(
  p_from_status TEXT,
  p_to_status TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  -- Valid transitions map
  RETURN CASE
    WHEN p_from_status = 'PENDING' THEN p_to_status IN ('QUARANTINED', 'APPROVED')
    WHEN p_from_status = 'QUARANTINED' THEN p_to_status IN ('REVIEWED', 'REJECTED')
    WHEN p_from_status = 'REVIEWED' THEN p_to_status IN ('APPROVED', 'REJECTED')
    WHEN p_from_status = 'APPROVED' THEN p_to_status IN ('REVOKED')
    WHEN p_from_status = 'REJECTED' THEN FALSE -- Terminal state
    WHEN p_from_status = 'REVOKED' THEN FALSE -- Terminal state
    ELSE FALSE
  END;
END;
$$;

COMMENT ON FUNCTION is_valid_trust_transition IS 'Validates source trust state machine transitions';

-- ====================================================================
-- 4. Calculate Source Trust Score Function
-- ====================================================================

CREATE OR REPLACE FUNCTION calculate_source_trust_score(p_source_id TEXT)
RETURNS NUMERIC(3,2)
LANGUAGE plpgsql
AS $$
DECLARE
  v_source RECORD;
  v_base_score NUMERIC(3,2);
  v_history_count INTEGER;
  v_rejection_count INTEGER;
BEGIN
  -- Get source details
  SELECT * INTO v_source
  FROM federis_document_sources
  WHERE source_id = p_source_id;

  IF NOT FOUND THEN
    RETURN 0.0;
  END IF;

  -- Base score by source type
  v_base_score := CASE v_source.source_type
    WHEN 'INTERNAL_DB' THEN 0.9
    WHEN 'INTEL_FEED' THEN 0.8
    WHEN 'FILE_UPLOAD' THEN 0.7
    WHEN 'EXTERNAL_API' THEN 0.5
    WHEN 'PUBLIC_API' THEN 0.4
    ELSE 0.5
  END;

  -- Adjust for trust history
  SELECT COUNT(*) INTO v_history_count
  FROM federis_source_trust_transitions
  WHERE source_id = p_source_id;

  SELECT COUNT(*) INTO v_rejection_count
  FROM federis_source_trust_transitions
  WHERE source_id = p_source_id
    AND to_status IN ('REJECTED', 'REVOKED', 'QUARANTINED');

  -- Reduce score for poor history
  IF v_rejection_count > 0 THEN
    v_base_score := v_base_score - (v_rejection_count * 0.2);
  END IF;

  -- Increase score for good history (multiple approvals)
  IF v_history_count > 3 AND v_rejection_count = 0 THEN
    v_base_score := v_base_score + 0.1;
  END IF;

  -- Clamp to 0.0 - 1.0
  v_base_score := GREATEST(0.0, LEAST(1.0, v_base_score));

  RETURN v_base_score;
END;
$$;

COMMENT ON FUNCTION calculate_source_trust_score IS 'Calculates trust score (0.0-1.0) based on source type and history';

-- ====================================================================
-- 5. Check if Source Requires Maker-Checker Function
-- ====================================================================

CREATE OR REPLACE FUNCTION should_require_maker_checker(p_source_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
  v_source RECORD;
BEGIN
  SELECT risk_level, classification, source_type
  INTO v_source
  FROM federis_document_sources
  WHERE source_id = p_source_id;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  -- Require maker-checker for:
  -- 1. HIGH or CRITICAL risk level
  -- 2. TOP_SECRET or SECRET classification
  -- 3. EXTERNAL_API source type
  RETURN (
    v_source.risk_level IN ('HIGH', 'CRITICAL')
    OR v_source.classification IN ('TOP_SECRET', 'SECRET')
    OR v_source.source_type = 'EXTERNAL_API'
  );
END;
$$;

COMMENT ON FUNCTION should_require_maker_checker IS 'Determines if source requires 2 independent approvals';

-- ====================================================================
-- 6. Record Trust Transition Function
-- ====================================================================

CREATE OR REPLACE FUNCTION record_trust_transition(
  p_source_id TEXT,
  p_from_status TEXT,
  p_to_status TEXT,
  p_reviewer_id TEXT,
  p_reviewer_role TEXT,
  p_reason TEXT,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  v_transition_id TEXT;
  v_tenant_id TEXT;
BEGIN
  -- Validate transition
  IF NOT is_valid_trust_transition(p_from_status, p_to_status) THEN
    RAISE EXCEPTION 'Invalid trust transition: % -> %', p_from_status, p_to_status;
  END IF;

  -- Get tenant_id
  SELECT tenant_id INTO v_tenant_id
  FROM federis_document_sources
  WHERE source_id = p_source_id;

  -- Generate transition ID
  v_transition_id := gen_random_uuid()::text;

  -- Record transition
  INSERT INTO federis_source_trust_transitions (
    transition_id,
    source_id,
    from_status,
    to_status,
    reviewer_id,
    reviewer_role,
    reason,
    metadata,
    tenant_id
  ) VALUES (
    v_transition_id,
    p_source_id,
    p_from_status,
    p_to_status,
    p_reviewer_id,
    p_reviewer_role,
    p_reason,
    p_metadata,
    v_tenant_id
  );

  RETURN v_transition_id;
END;
$$;

COMMENT ON FUNCTION record_trust_transition IS 'Records a trust status transition with audit trail';

-- ====================================================================
-- 7. Check Maker-Checker Approvals Function
-- ====================================================================

CREATE OR REPLACE FUNCTION has_sufficient_approvals(p_source_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
  v_requires_maker_checker BOOLEAN;
  v_approval_count INTEGER;
  v_last_quarantine TIMESTAMP;
BEGIN
  -- Check if maker-checker required
  SELECT requires_maker_checker INTO v_requires_maker_checker
  FROM federis_document_sources
  WHERE source_id = p_source_id;

  -- If not required, 1 approval is enough
  IF NOT v_requires_maker_checker THEN
    RETURN TRUE;
  END IF;

  -- Get last quarantine time
  SELECT MAX(created_at) INTO v_last_quarantine
  FROM federis_source_trust_transitions
  WHERE source_id = p_source_id
    AND to_status = 'QUARANTINED';

  -- Count unique approvers since last quarantine
  SELECT COUNT(DISTINCT reviewer_id) INTO v_approval_count
  FROM federis_source_trust_transitions
  WHERE source_id = p_source_id
    AND to_status = 'APPROVED'
    AND (v_last_quarantine IS NULL OR created_at > v_last_quarantine);

  -- Need at least 2 unique approvers
  RETURN v_approval_count >= 2;
END;
$$;

COMMENT ON FUNCTION has_sufficient_approvals IS 'Checks if source has enough approvals (maker-checker for HIGH/CRITICAL)';

-- ====================================================================
-- 8. Auto-Update Trust Score Trigger
-- ====================================================================

CREATE OR REPLACE FUNCTION auto_update_trust_score()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  -- Recalculate trust score on status change
  NEW.trust_score := calculate_source_trust_score(NEW.source_id);

  -- Auto-set maker-checker requirement
  NEW.requires_maker_checker := should_require_maker_checker(NEW.source_id);

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_auto_update_trust_score ON federis_document_sources;
CREATE TRIGGER trigger_auto_update_trust_score
  BEFORE UPDATE OF trust_status ON federis_document_sources
  FOR EACH ROW
  EXECUTE FUNCTION auto_update_trust_score();

-- ====================================================================
-- 9. Seed Test Data
-- ====================================================================

-- Update existing sources with trust status
UPDATE federis_document_sources
SET
  trust_status = CASE
    WHEN source_type IN ('INTERNAL_REVIEW_MEMO', 'MISSION_NOTE') THEN 'APPROVED'
    WHEN source_type = 'PARTNER_FEED' THEN 'QUARANTINED'
    ELSE 'PENDING'
  END,
  trust_score = CASE
    WHEN source_type IN ('INTERNAL_REVIEW_MEMO', 'MISSION_NOTE') THEN 0.9
    WHEN source_type = 'POLICY_CIRCULAR' THEN 0.7
    WHEN source_type = 'PARTNER_FEED' THEN 0.3
    ELSE 0.5
  END,
  risk_level = CASE
    WHEN source_type = 'PARTNER_FEED' THEN 'CRITICAL'
    WHEN source_type IN ('RADAR_REPORT', 'INTELLIGENCE_NOTE') THEN 'HIGH'
    ELSE 'MEDIUM'
  END,
  requires_maker_checker = (
    source_type IN ('PARTNER_FEED', 'RADAR_REPORT')
  );

-- Insert sample trust transitions for demo
DO $$
DECLARE
  v_source_id TEXT;
BEGIN
  -- Get a sample source
  SELECT source_id INTO v_source_id
  FROM federis_document_sources
  WHERE trust_status = 'APPROVED'
  LIMIT 1;

  IF v_source_id IS NOT NULL THEN
    -- Record sample transition history
    INSERT INTO federis_source_trust_transitions (
      source_id,
      from_status,
      to_status,
      reviewer_id,
      reviewer_role,
      reason,
      tenant_id,
      created_at
    ) VALUES
      (
        v_source_id,
        'PENDING',
        'QUARANTINED',
        'security_admin',
        'security-admin',
        'Initial security review',
        (SELECT tenant_id FROM federis_document_sources WHERE source_id = v_source_id),
        now() - interval '5 days'
      ),
      (
        v_source_id,
        'QUARANTINED',
        'REVIEWED',
        'security_admin',
        'security-admin',
        'Security review completed - no issues found',
        (SELECT tenant_id FROM federis_document_sources WHERE source_id = v_source_id),
        now() - interval '4 days'
      ),
      (
        v_source_id,
        'REVIEWED',
        'APPROVED',
        'analyst_l2',
        'analyst-l2',
        'Source validated and approved for ingestion',
        (SELECT tenant_id FROM federis_document_sources WHERE source_id = v_source_id),
        now() - interval '3 days'
      );
  END IF;
END $$;

-- ====================================================================
-- 10. Create Quarantine Queue View
-- ====================================================================

CREATE OR REPLACE VIEW federis_source_quarantine_queue AS
SELECT
  ds.source_id,
  ds.title as source_name,
  ds.source_type,
  ds.trust_status,
  ds.trust_score,
  ds.risk_level,
  ds.quarantine_reason,
  ds.reviewer_id,
  ds.reviewed_at,
  ds.requires_maker_checker,
  ds.approval_count,
  ds.tenant_id,
  ds.created_at,
  (
    SELECT COUNT(DISTINCT reviewer_id)
    FROM federis_source_trust_transitions
    WHERE source_id = ds.source_id
      AND to_status = 'APPROVED'
      AND created_at > COALESCE(
        (SELECT MAX(created_at) FROM federis_source_trust_transitions
         WHERE source_id = ds.source_id AND to_status = 'QUARANTINED'),
        '1970-01-01'
      )
  ) as current_approval_count
FROM federis_document_sources ds
WHERE ds.trust_status IN ('QUARANTINED', 'REVIEWED')
ORDER BY
  CASE ds.risk_level
    WHEN 'CRITICAL' THEN 1
    WHEN 'HIGH' THEN 2
    WHEN 'MEDIUM' THEN 3
    WHEN 'LOW' THEN 4
  END,
  ds.created_at DESC;

COMMENT ON VIEW federis_source_quarantine_queue IS 'Sources requiring review, ordered by risk level';

-- ====================================================================
-- 11. Add RLS Policies for Source Trust
-- ====================================================================

-- Trust transitions - users can see transitions for their tenant
CREATE POLICY source_trust_transitions_tenant_isolation
  ON federis_source_trust_transitions
  FOR SELECT
  TO PUBLIC
  USING (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- Only security admins can insert transitions
CREATE POLICY source_trust_transitions_insert
  ON federis_source_trust_transitions
  FOR INSERT
  TO PUBLIC
  WITH CHECK (
    is_platform_admin()
    OR current_user_role() IN ('security-admin', 'devops')
  );

-- Enable RLS
ALTER TABLE federis_source_trust_transitions ENABLE ROW LEVEL SECURITY;
