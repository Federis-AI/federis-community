#!/usr/bin/env sh

set -eu

node <<'EOF'
const fs = require("node:fs");

const outputPath = process.env.FEDERIS_CHAT_RUNTIME_CONFIG_PATH || "/tmp/runtime-config.js";
const config = {
  // Preserve an explicitly empty value: it means use the page's own origin.
  apiBaseUrl: process.env.VITE_FEDERIS_API_BASE_URL ?? undefined,
  authMode: process.env.VITE_FEDERIS_AUTH_MODE || undefined,
  keycloakIssuer: process.env.VITE_FEDERIS_KEYCLOAK_ISSUER || undefined,
  keycloakClientId: process.env.VITE_FEDERIS_KEYCLOAK_CLIENT_ID || undefined,
  keycloakScope: process.env.VITE_FEDERIS_KEYCLOAK_SCOPE || undefined,
  keycloakRedirectUri: process.env.VITE_FEDERIS_KEYCLOAK_REDIRECT_URI || undefined,
  keycloakLogoutRedirectUri:
    process.env.VITE_FEDERIS_KEYCLOAK_LOGOUT_REDIRECT_URI || undefined
};

fs.writeFileSync(
  outputPath,
  `window.__FEDERIS_RUNTIME_CONFIG__ = ${JSON.stringify(config, null, 2)};\n`,
  "utf8"
);
EOF

exec node ./serve-static.mjs
