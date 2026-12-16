-- Migration: 0133_mrmf_institution_evidence.sql
-- Description: Institution evidence register (RBI MRMF, the requirement
--   matrix's "bank evidence" column). Each item is evidence the bank attaches
--   for one requirement row: the stored document (URI and SHA-256 of its
--   bytes, as stored by the evidence store), who submitted it, and an
--   independent review with an expiry. A row is satisfied only by an
--   accepted, unexpired item; nothing is satisfied by being listed.
-- Created: 2026-10-19
-- Dependencies: Migration 0128 (evidence storage)

BEGIN;

CREATE TABLE IF NOT EXISTS federis_institution_evidence (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        TEXT        NOT NULL,
  requirement_id   TEXT        NOT NULL,
  title            TEXT        NOT NULL,
  document_uri     TEXT        NOT NULL,
  content_sha256   TEXT        NOT NULL,
  content_type     TEXT        NOT NULL,
  size_bytes       INTEGER     NOT NULL,
  submitted_by_id  TEXT        NOT NULL,
  submitted_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  review_status    TEXT        NOT NULL DEFAULT 'PENDING_REVIEW',
  reviewed_by_id   TEXT,
  reviewed_at      TIMESTAMPTZ,
  review_note      TEXT,
  valid_until      TIMESTAMPTZ,
  row_version      INTEGER     NOT NULL DEFAULT 1,
  CONSTRAINT institution_evidence_status_valid CHECK (review_status IN ('PENDING_REVIEW', 'ACCEPTED', 'REJECTED')),
  CONSTRAINT institution_evidence_hash_format CHECK (content_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  -- Reviewed by someone other than the submitter, with a note; accepted evidence expires.
  CONSTRAINT institution_evidence_review_independent CHECK (
    review_status = 'PENDING_REVIEW'
    OR (reviewed_by_id IS NOT NULL AND reviewed_at IS NOT NULL AND review_note IS NOT NULL
        AND lower(btrim(reviewed_by_id)) <> lower(btrim(submitted_by_id)))
  ),
  CONSTRAINT institution_evidence_accepted_expires CHECK (
    review_status <> 'ACCEPTED' OR (valid_until IS NOT NULL AND valid_until > reviewed_at)
  )
);
CREATE INDEX IF NOT EXISTS idx_institution_evidence_tenant_requirement ON federis_institution_evidence (tenant_id, requirement_id);
ALTER TABLE federis_institution_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_institution_evidence FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS institution_evidence_rls_tenant ON federis_institution_evidence;
CREATE POLICY institution_evidence_rls_tenant ON federis_institution_evidence AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMIT;
