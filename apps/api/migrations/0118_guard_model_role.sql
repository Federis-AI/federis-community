-- The "guard" model role: the model guardrail rules of type ML_CLASSIFIER /
-- BIAS ask whether an answer shows social bias (guard-model.ts), chosen on
-- the Guardrails page like the Knowledge Base's models.
--   judge — a chat model rates the text (structured JSON)
--   guard — a guard model answers natively (Granite Guardian's
--           guardian_config risk "social_bias")
-- NULL: no guard model; bias rules flag for review instead of evaluating.
ALTER TABLE federis_model_role_assignment ADD COLUMN IF NOT EXISTS guard_model_id TEXT;
ALTER TABLE federis_model_role_assignment ADD COLUMN IF NOT EXISTS guard_model_mode TEXT;
ALTER TABLE federis_model_role_assignment DROP CONSTRAINT IF EXISTS model_role_assignment_guard_mode_check;
ALTER TABLE federis_model_role_assignment ADD CONSTRAINT model_role_assignment_guard_mode_check
  CHECK (guard_model_mode IS NULL OR guard_model_mode IN ('judge', 'guard'));
