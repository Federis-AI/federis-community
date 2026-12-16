-- 0058: Persistent global guardrail enforcement config.
-- Backs PUT /api/admin/guardrails/config, which previously echoed the
-- request body back without persisting anything — the STRICT/MODERATE/
-- PERMISSIVE selector in the Guardrails Rules UI had no real effect.

BEGIN;

CREATE TABLE IF NOT EXISTS federis_guardrail_enforcement_config (
  id                  BOOLEAN PRIMARY KEY DEFAULT true CHECK (id = true), -- singleton row
  mode                TEXT NOT NULL DEFAULT 'MODERATE' CHECK (mode IN ('STRICT','MODERATE','PERMISSIVE')),
  block_on_uncertainty BOOLEAN NOT NULL DEFAULT false,
  log_all_requests    BOOLEAN NOT NULL DEFAULT true,
  alert_threshold     INTEGER NOT NULL DEFAULT 10,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO federis_guardrail_enforcement_config (id) VALUES (true) ON CONFLICT DO NOTHING;

COMMIT;
