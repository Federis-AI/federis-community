#!/usr/bin/env sh

set -eu

node <<'EOF'
const fs = require("node:fs");

const appDir = process.env.FEDERIS_WEB_APP_DIR || "/workspace/apps/admin";
const outputPath =
  process.env.FEDERIS_WEB_RUNTIME_CONFIG_PATH || "/tmp/runtime-config.js";
const config = {
  // Preserve an explicitly empty value: it means use the page's own origin.
  apiBaseUrl: process.env.VITE_FEDERIS_API_BASE_URL ?? undefined,
  authMode: process.env.VITE_FEDERIS_AUTH_MODE || undefined,
  keycloakIssuer: process.env.VITE_FEDERIS_KEYCLOAK_ISSUER || undefined,
  keycloakClientId: process.env.VITE_FEDERIS_KEYCLOAK_CLIENT_ID || undefined,
  keycloakScope: process.env.VITE_FEDERIS_KEYCLOAK_SCOPE || undefined,
  keycloakRedirectUri: process.env.VITE_FEDERIS_KEYCLOAK_REDIRECT_URI || undefined,
  keycloakLogoutRedirectUri:
    process.env.VITE_FEDERIS_KEYCLOAK_LOGOUT_REDIRECT_URI || undefined,
  mockMode: process.env.VITE_FEDERIS_MOCK_MODE === "true",
  deploymentFlavour: process.env.VITE_FEDERIS_DEPLOYMENT_FLAVOUR || undefined
};

fs.writeFileSync(
  outputPath,
  `window.__FEDERIS_RUNTIME_CONFIG__ = ${JSON.stringify(config, null, 2)};\n`,
  "utf8"
);
EOF

cd "${FEDERIS_WEB_APP_DIR:-/workspace/apps/admin}"
exec node "${FEDERIS_WEB_SERVER_PATH:-/workspace/apps/admin/serve-static.mjs}"
