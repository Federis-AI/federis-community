-- Migration: 0137_mrmf_framework_board_approval.sql
-- Description: RBI MRMF §§9-11 (MRM-002/004/006): the approved framework,
--   recorded with the RMCB's own document as proof. A draft carries the
--   exact settings snapshot put to the RMCB (and its SHA-256); Platform
--   Admin uploads the proof (RMCB resolution or minutes extract, stored
--   write-once with its SHA-256) with the approval details; the RMCB admin
--   verifies the document and the settings; Platform Admin then approves,
--   which publishes it. The version in force is the published one with the
--   latest effective date that has arrived (status + date; no end date is
--   kept), so an approval may take effect later. Published versions are
--   immutable outright, and so are their control-profile rows.
--   Re-runnable.
-- Created: 2026-10-21

ALTER TABLE federis_mrmf_framework_versions
  ADD COLUMN IF NOT EXISTS settings_snapshot     JSONB,
  ADD COLUMN IF NOT EXISTS settings_sha256       TEXT,
  ADD COLUMN IF NOT EXISTS bank_policy_reference TEXT,
  ADD COLUMN IF NOT EXISTS resolution_ref        TEXT,
  ADD COLUMN IF NOT EXISTS meeting_date          DATE,
  ADD COLUMN IF NOT EXISTS proof_document_uri    TEXT,
  ADD COLUMN IF NOT EXISTS proof_document_title  TEXT,
  ADD COLUMN IF NOT EXISTS proof_content_type    TEXT,
  ADD COLUMN IF NOT EXISTS proof_size_bytes      BIGINT,
  ADD COLUMN IF NOT EXISTS proof_sha256          TEXT,
  ADD COLUMN IF NOT EXISTS submitted_by_id       TEXT,
  ADD COLUMN IF NOT EXISTS submitted_at          TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS verified_by_id        TEXT,
  ADD COLUMN IF NOT EXISTS verified_at           TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mrmf_framework_sha256_format') THEN
    ALTER TABLE federis_mrmf_framework_versions
      ADD CONSTRAINT mrmf_framework_sha256_format
      CHECK ((settings_sha256 IS NULL OR settings_sha256 ~ '^sha256:[0-9a-f]{64}$')
         AND (proof_sha256 IS NULL OR proof_sha256 ~ '^sha256:[0-9a-f]{64}$'));
  END IF;
  -- A proof is complete or absent: the document and its details go together,
  -- and only an uploaded proof can be verified.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mrmf_framework_proof_complete') THEN
    ALTER TABLE federis_mrmf_framework_versions
      ADD CONSTRAINT mrmf_framework_proof_complete
      CHECK (
        (submitted_by_id IS NULL AND proof_document_uri IS NULL AND proof_sha256 IS NULL AND verified_by_id IS NULL)
        OR (submitted_by_id IS NOT NULL AND submitted_at IS NOT NULL AND proof_document_uri IS NOT NULL
            AND proof_sha256 IS NOT NULL AND resolution_ref IS NOT NULL AND meeting_date IS NOT NULL
            AND bank_policy_reference IS NOT NULL)
      );
  END IF;
  -- Whoever uploaded the proof never verifies it.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mrmf_framework_verifier_not_submitter') THEN
    ALTER TABLE federis_mrmf_framework_versions
      ADD CONSTRAINT mrmf_framework_verifier_not_submitter
      CHECK (verified_by_id IS NULL OR (verified_at IS NOT NULL AND verified_by_id <> submitted_by_id));
  END IF;
  -- The independent check is now the RMCB admin's verification, so 0079's
  -- "approver is not the draft's creator" gives way to "approver is not
  -- the verifier" (below): Platform Admin may prepare, upload and approve.
  ALTER TABLE federis_mrmf_framework_versions DROP CONSTRAINT IF EXISTS mrmf_framework_maker_checker;
  -- Whoever verified it never approves it.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mrmf_framework_approver_not_verifier') THEN
    ALTER TABLE federis_mrmf_framework_versions
      ADD CONSTRAINT mrmf_framework_approver_not_verifier
      CHECK (publication_status = 'DRAFT' OR verified_by_id IS NULL OR approved_by_id <> verified_by_id);
  END IF;
END $$;

-- Several published versions coexist (earlier, in force, scheduled); the
-- one in force is chosen by date, so no per-tenant uniqueness applies.
DROP INDEX IF EXISTS federis_mrmf_framework_one_published;
CREATE INDEX IF NOT EXISTS federis_mrmf_framework_published_by_date
  ON federis_mrmf_framework_versions (tenant_id, effective_from DESC, version_number DESC) WHERE publication_status = 'PUBLISHED';

-- A published (or legacy superseded) version is immutable outright and is
-- never deleted: a later version replaces it by taking effect.
CREATE OR REPLACE FUNCTION federis_reject_published_framework_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.publication_status IN ('PUBLISHED', 'SUPERSEDED') THEN
    RAISE EXCEPTION 'published MRMF framework versions are immutable';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- The control profile a published (or superseded) framework enforced is
-- part of what was approved: never changed or removed afterwards.
CREATE OR REPLACE FUNCTION federis_reject_published_profile_mutation()
RETURNS TRIGGER AS $$
DECLARE
  v_status TEXT;
BEGIN
  SELECT publication_status INTO v_status
    FROM federis_mrmf_framework_versions
   WHERE id = COALESCE(OLD.framework_id, NEW.framework_id);
  IF v_status IN ('PUBLISHED', 'SUPERSEDED') THEN
    RAISE EXCEPTION 'control profiles of a published MRMF framework are immutable';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS mrmf_control_profile_published_immutable ON federis_control_profiles;
CREATE TRIGGER mrmf_control_profile_published_immutable
  BEFORE UPDATE OR DELETE ON federis_control_profiles
  FOR EACH ROW EXECUTE FUNCTION federis_reject_published_profile_mutation();

-- Approval is never inferred (MRM-002): a version becomes PUBLISHED only
-- with its settings snapshot, the RMCB's proof, the RMCB admin's
-- verification and an approver.
CREATE OR REPLACE FUNCTION federis_require_framework_board_proof()
RETURNS TRIGGER AS $$
BEGIN
  -- Once the proof is uploaded, the settings it approves are fixed (sending
  -- the proof back clears it, which opens them again).
  IF TG_OP = 'UPDATE' AND OLD.submitted_by_id IS NOT NULL AND NEW.submitted_by_id IS NOT NULL
     AND (NEW.settings_snapshot IS DISTINCT FROM OLD.settings_snapshot OR NEW.settings_sha256 IS DISTINCT FROM OLD.settings_sha256) THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a framework draft''s settings cannot change once the RMCB''s proof is uploaded';
  END IF;
  IF NEW.publication_status = 'PUBLISHED'
     AND (TG_OP = 'INSERT' OR OLD.publication_status IS DISTINCT FROM 'PUBLISHED')
     AND (NEW.settings_snapshot IS NULL OR NEW.settings_sha256 IS NULL OR NEW.proof_sha256 IS NULL
          OR NEW.submitted_by_id IS NULL OR NEW.verified_by_id IS NULL
          OR NEW.approved_by_id IS NULL OR NEW.approved_at IS NULL) THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a framework version is published only with its settings snapshot, the RMCB''s proof, the RMCB admin''s verification and an approver';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS mrmf_framework_requires_board_proof ON federis_mrmf_framework_versions;
CREATE TRIGGER mrmf_framework_requires_board_proof
  BEFORE INSERT OR UPDATE ON federis_mrmf_framework_versions
  FOR EACH ROW EXECUTE FUNCTION federis_require_framework_board_proof();

COMMENT ON COLUMN federis_mrmf_framework_versions.settings_snapshot IS
  'The control-profile settings put to the RMCB for approval (published overrides shape); fixed with the draft.';
COMMENT ON COLUMN federis_mrmf_framework_versions.proof_sha256 IS
  'SHA-256 of the RMCB''s approval document, checked on upload, on verification, on approval and on every download.';
