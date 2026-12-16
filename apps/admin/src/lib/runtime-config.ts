/**
 * Deployment flavour controls which nav sections and features are visible.
 *
 * bedrock-federis — Single-VM deployment backed by AWS Bedrock.
 *   Only sections with a live API provider are shown. GPU, cluster,
 *   full-stack infrastructure, and vLLM-dependent sections are hidden.
 *
 * full-control-plane — Full-cluster deployment with vLLM GPU workers, SPIRE,
 *   GitOps, SIEM, anomaly detection, and all operational infrastructure.
 *   All nav sections are shown.
 *
 * Set via VITE_FEDERIS_DEPLOYMENT_FLAVOUR at build time, or override at
 * runtime via window.__FEDERIS_RUNTIME_CONFIG__.deploymentFlavour.
 * Defaults to 'bedrock-federis'.
 */
export type DeploymentFlavour = "bedrock-federis" | "aws-full" | "full-control-plane";

export type RuntimeConfig = {
  apiBaseUrl?: string;
  authMode?: "disabled" | "keycloak";
  keycloakIssuer?: string;
  keycloakClientId?: string;
  keycloakScope?: string;
  keycloakRedirectUri?: string;
  keycloakLogoutRedirectUri?: string;
  mockMode?: boolean;
  standaloneEnabled?: boolean;
  deploymentFlavour?: DeploymentFlavour;
};

declare global {
  interface Window {
    __FEDERIS_RUNTIME_CONFIG__?: RuntimeConfig;
  }
}

const normalize = (value: string | undefined): string | undefined => {
  if (!value) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
};

export const getRuntimeConfig = (): RuntimeConfig => {
  const runtime = globalThis.window?.__FEDERIS_RUNTIME_CONFIG__ ?? {};
  const apiBaseUrl = normalize(
    runtime.apiBaseUrl ?? import.meta.env.VITE_FEDERIS_API_BASE_URL
  );
  const authMode =
    (normalize(runtime.authMode ?? import.meta.env.VITE_FEDERIS_AUTH_MODE) as
      | "disabled"
      | "keycloak"
      | undefined) ?? "disabled";
  const keycloakIssuer = normalize(
    runtime.keycloakIssuer ?? import.meta.env.VITE_FEDERIS_KEYCLOAK_ISSUER
  );
  const keycloakClientId = normalize(
    runtime.keycloakClientId ?? import.meta.env.VITE_FEDERIS_KEYCLOAK_CLIENT_ID
  );
  const keycloakScope =
    normalize(
      runtime.keycloakScope ?? import.meta.env.VITE_FEDERIS_KEYCLOAK_SCOPE
    ) ?? "openid profile email";
  const keycloakRedirectUri = normalize(
    runtime.keycloakRedirectUri ??
      import.meta.env.VITE_FEDERIS_KEYCLOAK_REDIRECT_URI
  );
  const keycloakLogoutRedirectUri = normalize(
    runtime.keycloakLogoutRedirectUri ??
      import.meta.env.VITE_FEDERIS_KEYCLOAK_LOGOUT_REDIRECT_URI
  );

  const mockMode =
    runtime.mockMode !== undefined
      ? !!runtime.mockMode
      : import.meta.env.VITE_FEDERIS_MOCK_MODE === "true" || import.meta.env.VITE_FEDERIS_MOCK_MODE === true;

  const deploymentFlavour: DeploymentFlavour =
    (runtime.deploymentFlavour as DeploymentFlavour | undefined) ??
    (import.meta.env.VITE_FEDERIS_DEPLOYMENT_FLAVOUR as DeploymentFlavour | undefined) ??
    "bedrock-federis";

  return {
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    authMode,
    ...(keycloakIssuer ? { keycloakIssuer } : {}),
    ...(keycloakClientId ? { keycloakClientId } : {}),
    ...(keycloakScope ? { keycloakScope } : {}),
    ...(keycloakRedirectUri ? { keycloakRedirectUri } : {}),
    ...(keycloakLogoutRedirectUri ? { keycloakLogoutRedirectUri } : {}),
    mockMode,
    deploymentFlavour
  };
};
