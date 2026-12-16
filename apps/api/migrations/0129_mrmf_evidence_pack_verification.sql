-- Migration: 0129_mrmf_evidence_pack_verification.sql
-- Description: RBI MRMF F09/F10 - persist the latest evidence-pack verification.
--   GET /api/v2/mrmf/evidence-packs/:id/verify re-reads and re-hashes the
--   stored bytes. Its outcome is now recorded here so a tampered or missing
--   pack stops presenting its creation-time verification. Reports and lists
--   use last_verification_status, never integrity_verified alone.
--   integrity_verified/verified_at keep recording the verification at
--   creation; together with the hash, URI and size they stay immutable
--   under the 0128 trigger, which this migration does not change.
-- Created: 2026-10-19
-- Dependencies: Migrations 0083, 0128
-- Re-runnable: ADD COLUMN IF NOT EXISTS, DROP CONSTRAINT IF EXISTS.

BEGIN;

ALTER TABLE federis_evidence_objects
  ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_verification_status TEXT;

-- Packs verified at creation (0128 route) carry that verification as their
-- latest outcome. Only rows that satisfy the 0128 invariant qualify: a
-- legacy row claiming integrity_verified with a stub hash stays NULL
-- ("never verified"), the fail-closed default, and is not touched (the
-- 0128 trigger would reject any update of it). Rows hidden from the
-- migration role by RLS also stay NULL.
UPDATE federis_evidence_objects
   SET last_verification_status = 'VERIFIED',
       last_verified_at = verified_at
 WHERE integrity_verified
   AND verified_at IS NOT NULL
   AND content_hash ~ '^sha256:[0-9a-f]{64}$'
   AND last_verification_status IS NULL;

ALTER TABLE federis_evidence_objects
  DROP CONSTRAINT IF EXISTS evidence_object_last_verification_valid;
ALTER TABLE federis_evidence_objects
  ADD CONSTRAINT evidence_object_last_verification_valid CHECK (
    (last_verification_status IS NULL AND last_verified_at IS NULL)
    OR (
      last_verified_at IS NOT NULL
      AND last_verification_status IN (
        'VERIFIED', 'HASH_MISMATCH', 'OBJECT_MISSING', 'LEGACY_STUB', 'STORAGE_UNAVAILABLE'
      )
      -- A stub hash can never be reported as verified.
      AND (last_verification_status <> 'VERIFIED' OR content_hash ~ '^sha256:[0-9a-f]{64}$')
    )
  );

COMMENT ON COLUMN federis_evidence_objects.last_verification_status IS
  'Outcome of the latest re-read and re-hash of the stored bytes; NULL when never verified. '
  'Presents integrity in reports instead of integrity_verified, which only records creation.';

COMMIT;
