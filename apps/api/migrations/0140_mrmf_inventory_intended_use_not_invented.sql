-- Migration: 0140_mrmf_inventory_intended_use_not_invented.sql
-- Description: The catalog-to-inventory sync used to write a fixed intended
--   use, 'General enterprise AI/ML capabilities', on every model it created,
--   whatever the model was for. It now takes the intended use from the Model
--   Factory request (the only way a model enters the inventory) and writes
--   'Not recorded' when there is none. This replaces the invented text on the
--   records the sync created; the next save of a model that has a request
--   fills in the real intended use. Re-runnable.
-- Created: 2026-10-21

UPDATE federis_mrmf_models
   SET intended_use = 'Not recorded', updated_at = NOW()
 WHERE created_by = 'system'
   AND intended_use = 'General enterprise AI/ML capabilities';
