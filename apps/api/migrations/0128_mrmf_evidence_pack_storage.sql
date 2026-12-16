-- Migration: 0128_mrmf_evidence_pack_storage.sql
-- Description: RBI MRMF F10 - evidence pack integrity invariants.
--   federis_evidence_objects (0083) already has storage_uri, content_hash,
--   integrity_verified and verified_at. The pack route now stores the bytes,
--   reads them back and re-hashes before setting integrity_verified; this
--   trigger makes the same rule hold for every write path:
--   - integrity_verified = true requires a real "sha256:<64 hex>" hash and
--     verified_at (no "sha256:stub:" row can claim verification);
--   - the hash, URI and size of a verified object cannot be changed.
--   Unverified legacy stub rows remain readable and are reported as
--   LEGACY_STUB by GET /api/v2/mrmf/evidence-packs/:id/verify.
-- Created: 2026-10-19
-- Dependencies: Migration 0083
-- Re-runnable: CREATE OR REPLACE FUNCTION, DROP TRIGGER IF EXISTS.

BEGIN;

CREATE OR REPLACE FUNCTION federis_evidence_object_integrity_guard()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.integrity_verified AND (
    NEW.content_hash IS DISTINCT FROM OLD.content_hash
    OR NEW.storage_uri IS DISTINCT FROM OLD.storage_uri
    OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'MRMF_INVARIANT: the hash, storage URI and size of a verified evidence object are immutable';
  END IF;

  IF NEW.integrity_verified AND (
    NEW.verified_at IS NULL
    OR NEW.content_hash !~ '^sha256:[0-9a-f]{64}$'
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'MRMF_INVARIANT: integrity_verified requires a sha256:<hex> content hash of the stored bytes and verified_at';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS evidence_object_integrity_guard ON federis_evidence_objects;
CREATE TRIGGER evidence_object_integrity_guard
  BEFORE INSERT OR UPDATE ON federis_evidence_objects
  FOR EACH ROW EXECUTE FUNCTION federis_evidence_object_integrity_guard();

COMMIT;
