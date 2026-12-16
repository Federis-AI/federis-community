// Local dev only — containers generate this file in entrypoint.sh.
// A relative API base keeps requests on Vite's proxy (no CORS); auth mode and
// Keycloak settings come from the root .env (VITE_FEDERIS_AUTH_MODE, ...).
// Optional modules are left unset here so VITE_FEDERIS_AGENT_STUDIO_ENABLED
// (root .env) decides; set modules: { agentStudio: true } to force one on.
window.__FEDERIS_RUNTIME_CONFIG__ = {
  apiBaseUrl: ""
};
