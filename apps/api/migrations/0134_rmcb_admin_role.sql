-- Migration: 0134_rmcb_admin_role.sql
-- Description: The RMCB admin role (committee decisions under RBI MRMF) is
--   assignable from the Users console: added to the stored operations role
--   catalog when absent. Re-runnable.
-- Created: 2026-10-20

UPDATE federis_control_plane_records
   SET payload = jsonb_set(
         payload,
         '{roles}',
         COALESCE(payload->'roles', '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'id', 'role_rmcb_admin',
           'name', 'RMCB_ADMIN',
           'description', 'Risk Management Committee of the Board: model oversight approval, committee acknowledgements, board risk appetite and business-case decisions.',
           'status', 'ACTIVE',
           'permissions', jsonb_build_array('evidence:read', 'audit:read', 'query:run'),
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
     SELECT 1 FROM jsonb_array_elements(COALESCE(payload->'roles', '[]'::jsonb)) role WHERE role->>'name' = 'RMCB_ADMIN'
   );
