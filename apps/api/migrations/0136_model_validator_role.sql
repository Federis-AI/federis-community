-- Migration: 0136_model_validator_role.sql
-- Description: The model validator (RBI MRMF §§29-33: independent validation
--   and audit trail review) is assignable from the Users console. Its
--   directory and identity-provider role is INTELLIGENCE_REVIEWER, which the
--   directory already accepts. Added to the stored operations role catalog
--   when absent. Re-runnable.
-- Created: 2026-10-20

UPDATE federis_control_plane_records
   SET payload = jsonb_set(
         payload,
         '{roles}',
         COALESCE(payload->'roles', '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'id', 'role_model_validator',
           'name', 'MODEL_VALIDATOR',
           'description', 'Model validator (RBI MRMF §§29-33): independent validation of models before and after deployment, validation reports and findings, and audit trail review.',
           'status', 'ACTIVE',
           'permissions', jsonb_build_array('evidence:read', 'audit:read', 'audit:verify', 'query:run'),
           'clearanceCeiling', 'TOP_SECRET',
           'assignable', true,
           'createdAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'updatedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
         ))
       ),
       version = version + 1,
       updated_at = now()
 WHERE record_key = 'operations'
   AND NOT EXISTS (
     SELECT 1 FROM jsonb_array_elements(COALESCE(payload->'roles', '[]'::jsonb)) role WHERE role->>'name' = 'MODEL_VALIDATOR'
   );
