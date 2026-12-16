-- Migration: 0146_mrmf_risk_appetite_approval.sql
-- Description: RBI MRMF §§11-12 risk appetite, drafted by Platform Admin or
--   Compliance and approved by the RMCB admin on the strength of the RMCB's
--   own resolution.
--   * The approval stores the resolution document's digest, title and type
--     beside its reference (the document itself is in the evidence store).
--   * A version number is unique per organisation, and at most one draft is
--     open at a time.
--   * A draft that is not wanted is kept as DISCARDED with who, when and why;
--     no version is ever deleted. A published, superseded or discarded version
--     never changes; a draft changes only by being published or discarded.
--   * A version cannot be published without the resolution's digest.
--   Re-runnable.
-- Created: 2026-10-22
-- Dependencies: Migration 0081

BEGIN;

ALTER TABLE federis_risk_appetite_versions
  ADD COLUMN IF NOT EXISTS approval_evidence_sha256       TEXT,
  ADD COLUMN IF NOT EXISTS approval_evidence_title        TEXT,
  ADD COLUMN IF NOT EXISTS approval_evidence_content_type TEXT,
  ADD COLUMN IF NOT EXISTS discarded_by                   TEXT,
  ADD COLUMN IF NOT EXISTS discarded_at                   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS discard_reason                 TEXT;

ALTER TABLE federis_risk_appetite_versions DROP CONSTRAINT IF EXISTS risk_appetite_publication_status;
ALTER TABLE federis_risk_appetite_versions
  ADD CONSTRAINT risk_appetite_publication_status
  CHECK (publication_status IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED', 'DISCARDED'));

ALTER TABLE federis_risk_appetite_versions DROP CONSTRAINT IF EXISTS risk_appetite_discard_recorded;
ALTER TABLE federis_risk_appetite_versions
  ADD CONSTRAINT risk_appetite_discard_recorded
  CHECK (publication_status <> 'DISCARDED' OR (discarded_by IS NOT NULL AND discarded_at IS NOT NULL AND discard_reason IS NOT NULL));

-- New and changed rows need the resolution's digest; versions published before
-- this migration are exempt (NOT VALID checks only rows written from now on).
ALTER TABLE federis_risk_appetite_versions DROP CONSTRAINT IF EXISTS risk_appetite_published_has_evidence_digest;
ALTER TABLE federis_risk_appetite_versions
  ADD CONSTRAINT risk_appetite_published_has_evidence_digest
  CHECK (publication_status NOT IN ('PUBLISHED', 'SUPERSEDED') OR approval_evidence_sha256 IS NOT NULL) NOT VALID;

CREATE UNIQUE INDEX IF NOT EXISTS risk_appetite_version_number_unique
  ON federis_risk_appetite_versions (tenant_id, version_number);
CREATE UNIQUE INDEX IF NOT EXISTS risk_appetite_one_open_draft
  ON federis_risk_appetite_versions (tenant_id) WHERE publication_status = 'DRAFT';

CREATE OR REPLACE FUNCTION federis_risk_appetite_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a risk appetite version is never deleted; discard a draft instead'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.publication_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a % risk appetite version never changes', lower(OLD.publication_status)
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.publication_status NOT IN ('PUBLISHED', 'DISCARDED') THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a risk appetite draft changes only by being published or discarded'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.publication_status = 'PUBLISHED' AND (NEW.approval_evidence_ref IS NULL OR NEW.approval_evidence_sha256 IS NULL) THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a risk appetite is published only with the RMCB resolution as evidence'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.version_number <> OLD.version_number
     OR NEW.thresholds IS DISTINCT FROM OLD.thresholds OR NEW.name <> OLD.name
     OR NEW.effective_from <> OLD.effective_from OR NEW.review_due_at <> OLD.review_due_at
     OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: what a risk appetite draft states cannot change; discard it and draft again'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS risk_appetite_guard ON federis_risk_appetite_versions;
CREATE TRIGGER risk_appetite_guard
  BEFORE UPDATE OR DELETE ON federis_risk_appetite_versions
  FOR EACH ROW EXECUTE FUNCTION federis_risk_appetite_guard();

-- Notifications about a risk appetite name it and close once it is decided:
-- the subject function of migration 0144 with a risk appetite branch.
CREATE OR REPLACE FUNCTION federis_governance_notification_subject(p_aggregate_type TEXT, p_aggregate_id UUID)
RETURNS TABLE (kind TEXT, noun TEXT, ref TEXT, status TEXT, done BOOLEAN, item_exists BOOLEAN)
LANGUAGE sql STABLE AS $$
  SELECT s.kind, s.noun, s.ref, s.status, s.done, s.item_exists FROM (
    SELECT 1 AS rank, 'FRAMEWORK' AS kind, 'framework version' AS noun,
           f.name || ' v' || f.version_number AS ref, f.publication_status AS status,
           f.publication_status IN ('PUBLISHED', 'SUPERSEDED') AS done, true AS item_exists
      FROM federis_mrmf_framework_versions f
     WHERE p_aggregate_type IN ('FrameworkApproval', 'Framework') AND f.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'HANDOFF', 'handoff', e.escalation_ref, e.escalation_status,
           e.escalation_status IN ('RESOLVED', 'CLOSED'), true
      FROM federis_human_escalations e
     WHERE p_aggregate_type IN ('HumanHandoff', 'HumanOversight') AND e.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'REVIEW_CASE', 'review case', c.case_ref, c.review_status,
           c.review_status IN ('DECIDED', 'CLOSED', 'CANCELLED'), true
      FROM federis_review_cases c
     WHERE p_aggregate_type IN ('HumanOversight', 'ResponseReview', 'TierReview') AND c.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'VALIDATION_CASE', 'validation case', v.case_ref, v.status,
           v.status IN ('ACCEPTED', 'CONDITIONAL_ACCEPTANCE', 'REJECTED', 'WITHDRAWN'), true
      FROM federis_validation_cases v
     WHERE p_aggregate_type IN ('Validation', 'LedgerEvidence') AND v.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'APPROVAL_REQUEST', 'approval request', a.request_ref, a.current_state,
           a.current_state IN ('APPROVED', 'CONDITIONALLY_APPROVED', 'REJECTED', 'WITHDRAWN', 'EXPIRED'), true
      FROM federis_approval_requests a
     WHERE p_aggregate_type IN ('Approval', 'LedgerEvidence') AND a.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'INSTITUTION_EVIDENCE', 'institution evidence', i.title, i.review_status,
           i.review_status IN ('ACCEPTED', 'REJECTED'), true
      FROM federis_institution_evidence i
     WHERE p_aggregate_type = 'InstitutionEvidence' AND i.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'MODEL', 'model', m.logical_id, m.lifecycle_state, false, true
      FROM federis_mrmf_models m
     WHERE p_aggregate_type = 'Inventory' AND m.id = p_aggregate_id
    UNION ALL
    SELECT 1, 'RISK_APPETITE', 'risk appetite', r.name || ' v' || r.version_number, r.publication_status,
           r.publication_status IN ('PUBLISHED', 'SUPERSEDED', 'DISCARDED'), true
      FROM federis_risk_appetite_versions r
     WHERE p_aggregate_type = 'Risk' AND r.id = p_aggregate_id
    UNION ALL
    SELECT 2, CASE p_aggregate_type WHEN 'HumanHandoff' THEN 'HANDOFF' ELSE 'FRAMEWORK' END,
           CASE p_aggregate_type WHEN 'HumanHandoff' THEN 'handoff' ELSE 'framework version' END,
           NULL, NULL, true, false
     WHERE p_aggregate_type IN ('FrameworkApproval', 'HumanHandoff')
    UNION ALL
    SELECT 3, NULL, NULL, NULL, NULL, false, false
  ) s
  ORDER BY s.rank
  LIMIT 1
$$;

COMMIT;
