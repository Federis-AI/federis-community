-- Migration: 0121_mrmf_tier_floor.sql
-- Description: RBI MRMF F03 — non-diluting tier floor on the v2 risk ledger.
--   A confirmed tier may not be lower than the calculated tier unless the
--   assessment cites an approved RISK_TIER_OVERRIDE exception. The API checks
--   this through the policy kernel (precise 409); this trigger enforces the
--   same invariant for every write path, including direct SQL as federis_app.
--   The calculated tier is also made immutable so it cannot be rewritten to
--   make room for a lower confirmation.
-- Created: 2026-10-19
-- Dependencies: 0049, 0078 (exception approvals), 0081 (risk assessments)

BEGIN;

ALTER TABLE federis_risk_assessments
  ADD COLUMN IF NOT EXISTS tier_override_exception_id UUID
    REFERENCES federis_model_exception_approvals(id),
  ADD COLUMN IF NOT EXISTS tier_override_rationale TEXT;

COMMENT ON COLUMN federis_risk_assessments.tier_override_exception_id IS
  'RISK_TIER_OVERRIDE exception that authorised confirming below the calculated tier (NULL when not lowered).';
COMMENT ON COLUMN federis_risk_assessments.tier_override_rationale IS
  'Confirmer''s rationale for applying the tier override.';

-- LOW = 1 … CRITICAL = 4 for both the catalog and the ledger vocabulary
-- (mirrors tierRank in apps/api/src/domain/mrmf/policy/tiers.ts). Unknown
-- labels raise rather than rank as LOW.
CREATE OR REPLACE FUNCTION federis_mrmf_tier_rank(tier TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF tier IS NULL THEN
    RETURN NULL;
  END IF;
  CASE tier
    WHEN 'LOW', 'TIER_4_LOW' THEN RETURN 1;
    WHEN 'MEDIUM', 'TIER_3_MEDIUM' THEN RETURN 2;
    WHEN 'HIGH', 'TIER_2_HIGH' THEN RETURN 3;
    WHEN 'CRITICAL', 'TIER_1_CRITICAL' THEN RETURN 4;
    ELSE
      RAISE EXCEPTION 'MRMF_INVARIANT: unknown risk tier %', tier USING ERRCODE = 'P0001';
  END CASE;
END;
$$;

-- Runs as the invoking role, so the exception lookup is also subject to the
-- exception table's tenant RLS; tenant_id is matched explicitly as well.
CREATE OR REPLACE FUNCTION federis_mrmf_enforce_tier_floor()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.calculated_tier IS DISTINCT FROM OLD.calculated_tier THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: calculated tier is immutable once assessed'
      USING ERRCODE = 'P0001';
  END IF;

  -- The floor is checked when the confirmation is written (insert, or a
  -- change to the confirmed tier or its override), so a row recorded before
  -- this rule does not block later unrelated updates. Mirrors the kernel's
  -- evaluateTierConfirmation (domain/mrmf/policy/tier-confirmation.ts).
  IF TG_OP = 'UPDATE'
     AND NEW.confirmed_tier IS NOT DISTINCT FROM OLD.confirmed_tier
     AND NEW.tier_override_exception_id IS NOT DISTINCT FROM OLD.tier_override_exception_id
     AND NEW.tier_override_rationale IS NOT DISTINCT FROM OLD.tier_override_rationale
     AND NEW.confirmed_by_id IS NOT DISTINCT FROM OLD.confirmed_by_id THEN
    RETURN NEW;
  END IF;

  IF NEW.confirmed_tier IS NULL
     OR federis_mrmf_tier_rank(NEW.confirmed_tier) >= federis_mrmf_tier_rank(NEW.calculated_tier) THEN
    RETURN NEW;
  END IF;

  IF NEW.tier_override_exception_id IS NULL
     OR NULLIF(btrim(COALESCE(NEW.tier_override_rationale, '')), '') IS NULL THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: confirmed tier cannot be lower than calculated tier without an approved override'
      USING ERRCODE = 'P0001';
  END IF;

  -- The override is validated when it is cited (insert, or a change to the
  -- confirmation); a later unrelated update is not undone by its expiry.
  IF TG_OP = 'INSERT'
     OR NEW.tier_override_exception_id IS DISTINCT FROM OLD.tier_override_exception_id
     OR NEW.confirmed_tier IS DISTINCT FROM OLD.confirmed_tier
     OR NEW.confirmed_by_id IS DISTINCT FROM OLD.confirmed_by_id THEN
    IF NEW.confirmed_by_id IS NULL OR NOT EXISTS (
      SELECT 1
        FROM federis_model_exception_approvals e
        JOIN federis_mrmf_models m ON m.id = NEW.model_id
       WHERE e.id = NEW.tier_override_exception_id
         AND e.tenant_id = NEW.tenant_id
         AND e.exception_type = 'RISK_TIER_OVERRIDE'
         AND e.status = 'ACTIVE'
         AND e.expires_at > now()
         AND e.model_id IN (m.id::text, m.model_catalog_id::text)
         AND NULLIF(btrim(COALESCE(e.approved_by_id, '')), '') IS NOT NULL
         AND lower(btrim(e.approved_by_id)) <> lower(btrim(NEW.confirmed_by_id))
    ) THEN
      RAISE EXCEPTION 'MRMF_INVARIANT: tier override must cite an ACTIVE, unexpired RISK_TIER_OVERRIDE exception for this model approved by someone other than the confirmer'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS federis_risk_assessments_tier_floor ON federis_risk_assessments;
CREATE TRIGGER federis_risk_assessments_tier_floor
  BEFORE INSERT OR UPDATE ON federis_risk_assessments
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_enforce_tier_floor();

COMMIT;
