-- Roadmap #7/#8 (capability evidence & confidence, conflict resolution):
-- persists what capability-discovery.ts previously only returned as a
-- one-off warning string. Every deploy writes one row per (model, modality,
-- source) — DECLARED (an admin set the checkbox) and/or VERIFIED (the HF
-- repo-id heuristic detected it) — so a model's capability history is
-- queryable rather than only ever visible in a single deploy-response
-- warning. Precedence (VERIFIED > DECLARED > UNKNOWN) is applied at read
-- time (see resolveEffectiveCapability in capability-discovery.ts), not
-- baked into the table, so a later re-verification never requires
-- rewriting history — old rows stay as evidence of what was known when.

CREATE TABLE IF NOT EXISTS capability_evidence (
  id                 BIGSERIAL PRIMARY KEY,
  model_id           TEXT NOT NULL,
  modality           TEXT NOT NULL CHECK (modality IN ('image', 'video', 'audio')),
  confidence         TEXT NOT NULL CHECK (confidence IN ('DECLARED', 'VERIFIED')),
  source             TEXT NOT NULL,
  detail             TEXT,
  detector_version   TEXT NOT NULL DEFAULT '1',
  detected_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_capability_evidence_model ON capability_evidence(model_id, modality, detected_at DESC);

COMMENT ON TABLE capability_evidence IS
  'Append-only capability evidence per (model, modality, source). Read via resolveEffectiveCapability (capability-discovery.ts) which applies VERIFIED > DECLARED > UNKNOWN precedence over the latest row per source, never overwriting history.';
