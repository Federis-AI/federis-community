export type RuntimeConfig = {
  apiBaseUrl?: string;
  authMode?: "disabled" | "keycloak";
  mockMode?: boolean;
  standaloneEnabled?: boolean;
  keycloakIssuer?: string;
  keycloakClientId?: string;
  keycloakScope?: string;
  keycloakRedirectUri?: string;
  keycloakLogoutRedirectUri?: string;
  deploymentFlavour?: "bedrock-federis" | "aws-full" | "full-control-plane";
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
  const standaloneEnabled =
    runtime.standaloneEnabled !== undefined
      ? !!runtime.standaloneEnabled
      : import.meta.env.VITE_FEDERIS_CHAT_STANDALONE_ENABLED === "true";
  const mockMode =
    runtime.mockMode !== undefined
      ? !!runtime.mockMode
      : import.meta.env.VITE_FEDERIS_MOCK_MODE === "true";
  const deploymentFlavour =
    runtime.deploymentFlavour ?? import.meta.env.VITE_FEDERIS_DEPLOYMENT_FLAVOUR;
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

  return {
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    authMode,
    standaloneEnabled,
    mockMode,
    ...(deploymentFlavour ? { deploymentFlavour } : {}),
    ...(keycloakIssuer ? { keycloakIssuer } : {}),
    ...(keycloakClientId ? { keycloakClientId } : {}),
    ...(keycloakScope ? { keycloakScope } : {}),
    ...(keycloakRedirectUri ? { keycloakRedirectUri } : {}),
    ...(keycloakLogoutRedirectUri ? { keycloakLogoutRedirectUri } : {})
  };
};
