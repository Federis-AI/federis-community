-- Seed placeholder SSO configurations for Microsoft Entra ID and Google Workspace.
-- These are disabled by default and require client credentials to be filled in
-- via the admin console (POST /api/admin/sso/presets/:presetId/activate).

INSERT INTO federis_sso_configurations (
  name, provider, enabled, protocol,
  client_id, client_secret_ref,
  scopes, attribute_mapping,
  provisioning_enabled, deprovisioning_enabled, jit_provisioning,
  default_role, configuration
) VALUES (
  'Microsoft Entra ID (Outlook)',
  'AZURE_AD',
  false,
  'OIDC',
  'CONFIGURE_ME',
  'vault:sso/microsoft/client-secret',
  ARRAY['openid', 'profile', 'email', 'User.Read'],
  '{"email": "email", "name": "name", "given_name": "firstName", "family_name": "lastName", "preferred_username": "username"}'::jsonb,
  true, false, true,
  'developer',
  '{
    "alias": "microsoft",
    "tenantId": "CONFIGURE_ME",
    "authorizationUrl": "https://login.microsoftonline.com/CONFIGURE_ME/oauth2/v2.0/authorize",
    "tokenUrl": "https://login.microsoftonline.com/CONFIGURE_ME/oauth2/v2.0/token",
    "jwksUrl": "https://login.microsoftonline.com/CONFIGURE_ME/discovery/v2.0/keys",
    "pkceEnabled": true,
    "setupComplete": false,
    "notes": "Fill in tenantId and clientId via admin console to activate"
  }'::jsonb
) ON CONFLICT DO NOTHING;

INSERT INTO federis_sso_configurations (
  name, provider, enabled, protocol,
  client_id, client_secret_ref,
  scopes, attribute_mapping,
  provisioning_enabled, deprovisioning_enabled, jit_provisioning,
  default_role, configuration
) VALUES (
  'Google Workspace',
  'GOOGLE_WORKSPACE',
  false,
  'OIDC',
  'CONFIGURE_ME',
  'vault:sso/google/client-secret',
  ARRAY['openid', 'profile', 'email'],
  '{"email": "email", "name": "name", "given_name": "firstName", "family_name": "lastName"}'::jsonb,
  true, false, true,
  'developer',
  '{
    "alias": "google",
    "hostedDomain": "",
    "setupComplete": false,
    "notes": "Fill in clientId and hostedDomain via admin console to activate"
  }'::jsonb
) ON CONFLICT DO NOTHING;
