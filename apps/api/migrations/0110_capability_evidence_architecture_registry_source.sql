-- Adds "architecture_registry" as a valid capability_evidence.source value.
-- Previously the ARCHITECTURE_RULES-derived evidence in
-- capability-discovery.ts was mislabeled "hf_config" (implying it was a
-- structural fact read directly out of config.json, when it's actually
-- this codebase's own hardcoded architecture-class -> capability lookup
-- table). Split out so genuine structural config.json evidence (a real
-- `vision_config` block) and the Hub's own curated `pipeline_tag`
-- (hf_metadata) can both correctly outrank the hardcoded-table fallback in
-- resolveEffectiveCapability's precedence — see capability-discovery.ts's
-- SOURCE_RANK comment.

ALTER TABLE capability_evidence DROP CONSTRAINT IF EXISTS capability_evidence_source_check;
ALTER TABLE capability_evidence ADD CONSTRAINT capability_evidence_source_check
  CHECK (source IN ('runtime_probe', 'hf_config', 'hf_processor', 'provider_metadata', 'hf_metadata', 'architecture_registry', 'heuristic', 'admin_declared'));
