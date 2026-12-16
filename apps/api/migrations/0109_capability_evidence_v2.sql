-- Redesigns capability_evidence (migration 0108) now that capability
-- discovery is real (Hugging Face config.json/processor inspection, not
-- just a repo-name regex). The old shape conflated "confidence" with "who
-- produced it" (DECLARED vs VERIFIED); the new shape separates capability,
-- status, confidence (HIGH/MEDIUM/LOW), and source (hf_config/hf_processor/
-- hf_metadata/heuristic/admin_declared) as independent dimensions — see
-- capability-discovery.ts's CapabilityEvidenceItem.
--
-- Dropped and recreated rather than ALTERed: 0108 has never been deployed
-- or committed (this is the same uncommitted implementation pass), holds no
-- real data, and the semantic meaning of its "confidence" column changed
-- entirely (old VERIFIED rows would misleadingly read as HIGH confidence
-- under the new model when they were really heuristic-only, i.e. LOW) — a
-- straight value migration would misrepresent history rather than preserve
-- it.

DROP TABLE IF EXISTS capability_evidence;

CREATE TABLE capability_evidence (
  id                 BIGSERIAL PRIMARY KEY,
  model_id           TEXT NOT NULL,
  capability         TEXT NOT NULL, -- e.g. "image_input", "task_generate"
  status             TEXT NOT NULL CHECK (status IN ('SUPPORTED', 'UNSUPPORTED', 'UNKNOWN')),
  confidence         TEXT NOT NULL CHECK (confidence IN ('HIGH', 'MEDIUM', 'LOW')),
  source             TEXT NOT NULL CHECK (source IN ('hf_config', 'hf_processor', 'hf_metadata', 'heuristic', 'admin_declared')),
  reason             TEXT NOT NULL,
  origin             TEXT, -- e.g. "config.json#architectures" — the exact file/field this evidence came from
  revision           TEXT, -- HF repo revision (commit sha) this evidence was fetched at, when known
  detector_version   TEXT NOT NULL DEFAULT '2',
  detected_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_capability_evidence_model ON capability_evidence(model_id, capability, detected_at DESC);

COMMENT ON TABLE capability_evidence IS
  'Append-only capability evidence per (model, capability, source). Precedence hf_config > hf_processor > hf_metadata > heuristic is applied at read time (resolveEffectiveCapability in capability-discovery.ts) over the latest row per source, never overwriting history. admin_declared rows are excluded from that precedence resolution by default — shown as a separate, non-competing signal.';
