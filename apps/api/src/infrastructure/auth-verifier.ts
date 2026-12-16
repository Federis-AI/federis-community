import { createPublicKey, verify as verifySignature } from "node:crypto";

import type { AuthPrincipal, AuthVerifier } from "../domain/ports.js";
import type { ApiConfig } from "./config.js";

type JwtHeader = {
  alg: string;
  kid?: string;
  typ?: string;
};

type JwtPayload = {
  sub: string;
  preferred_username?: string;
  tenant_id?: string;
  department?: string;
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  realm_access?: {
    roles?: string[];
  };
  resource_access?: Record<string, { roles?: string[] }>;
};

type JwksKey = {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
};

type JwksResponse = {
  keys: JwksKey[];
};

type KeycloakJwtVerifierOptions = {
  jwksUrl: string;
  issuer?: string;
  audience?: string;
  timeoutMs: number;
  jwksCacheTtlMs?: number;
  fetcher?: typeof fetch;
};

const decodeJsonSegment = <T>(segment: string): T =>
  JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T;

const hasAudience = (
  actual: JwtPayload["aud"],
  expected: string | undefined
): boolean => {
  if (!expected) {
    return true;
  }

  return Array.isArray(actual)
    ? actual.includes(expected)
    : actual === expected;
};

const collectRoles = (payload: JwtPayload): string[] => [
  ...(payload.realm_access?.roles ?? []),
  ...Object.values(payload.resource_access ?? {}).flatMap(
    (resource) => resource.roles ?? []
  )
];

export class DisabledAuthVerifier implements AuthVerifier {
  async verifyAuthorizationHeader(): Promise<AuthPrincipal> {
    return {
      subject: "anonymous-local-dev",
      userId: "anonymous-local-dev",
      roles: []
    };
  }
}

export class KeycloakJwtVerifier implements AuthVerifier {
  private readonly fetcher: typeof fetch;
  private readonly jwksCacheTtlMs: number;
  private jwksCache: { payload: JwksResponse; expiresAtMs: number } | null =
    null;

  constructor(private readonly options: KeycloakJwtVerifierOptions) {
    this.fetcher = options.fetcher ?? fetch;
    this.jwksCacheTtlMs = options.jwksCacheTtlMs ?? 5 * 60 * 1000;
  }

  async verifyAuthorizationHeader(
    header: string | undefined
  ): Promise<AuthPrincipal> {
    if (!header?.startsWith("Bearer ")) {
      throw new Error("Missing bearer token.");
    }

    const token = header.slice("Bearer ".length);
    const [encodedHeader, encodedPayload, encodedSignature] = token.split(".");

    if (!encodedHeader || !encodedPayload || !encodedSignature) {
      throw new Error("Malformed bearer token.");
    }

    const jwtHeader = decodeJsonSegment<JwtHeader>(encodedHeader);
    const payload = decodeJsonSegment<JwtPayload>(encodedPayload);

    if (jwtHeader.alg !== "RS256") {
      throw new Error("Only RS256 Keycloak tokens are accepted.");
    }

    if (!payload.sub) {
      throw new Error("Bearer token is missing subject.");
    }

    if (!payload.exp) {
      throw new Error("Bearer token is missing expiry.");
    }

    const jwks = await this.getJwks();
    let key = jwks.keys.find((candidate) => candidate.kid === jwtHeader.kid);

    if (!key) {
      const refreshedJwks = await this.getJwks({ forceRefresh: true });
      key = refreshedJwks.keys.find(
        (candidate) => candidate.kid === jwtHeader.kid
      );
    }

    if (!key) {
      throw new Error("No matching JWKS key found for bearer token.");
    }

    const publicKey = createPublicKey({
      key,
      format: "jwk"
    });
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signatureValid = verifySignature(
      "RSA-SHA256",
      Buffer.from(signingInput),
      publicKey,
      Buffer.from(encodedSignature, "base64url")
    );

    if (!signatureValid) {
      throw new Error("Bearer token signature verification failed.");
    }

    const now = Math.floor(Date.now() / 1000);

    if (payload.exp <= now) {
      throw new Error("Bearer token is expired.");
    }

    if (payload.nbf && payload.nbf > now) {
      throw new Error("Bearer token is not active yet.");
    }

    if (this.options.issuer && payload.iss !== this.options.issuer) {
      throw new Error("Bearer token issuer is not trusted.");
    }

    if (!hasAudience(payload.aud, this.options.audience)) {
      throw new Error("Bearer token audience is not authorized for Federis AI.");
    }

    return {
      subject: payload.sub,
      userId: payload.preferred_username ?? payload.sub,
      ...(payload.tenant_id ? { tenantId: payload.tenant_id } : {}),
      ...(payload.department ? { department: payload.department } : {}),
      claims: payload as unknown as Record<string, unknown>,
      ...(payload.iss ? { issuer: payload.iss } : {}),
      ...(payload.aud ? { audience: payload.aud } : {}),
      roles: collectRoles(payload)
    };
  }

  private async getJwks(
    options: { forceRefresh?: boolean } = {}
  ): Promise<JwksResponse> {
    if (
      !options.forceRefresh &&
      this.jwksCache &&
      this.jwksCache.expiresAtMs > Date.now()
    ) {
      return this.jwksCache.payload;
    }

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs
    );

    try {
      const response = await this.fetcher(this.options.jwksUrl, {
        method: "GET",
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`JWKS endpoint returned HTTP ${response.status}.`);
      }

      const payload = (await response.json()) as JwksResponse;

      if (!Array.isArray(payload.keys)) {
        throw new Error("JWKS endpoint returned an invalid key set.");
      }

      this.jwksCache = {
        payload,
        expiresAtMs: Date.now() + this.jwksCacheTtlMs
      };
      return payload;
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const buildAuthVerifier = (
  config: Pick<
    ApiConfig,
    | "FEDERIS_AUTH_MODE"
    | "FEDERIS_KEYCLOAK_JWKS_URL"
    | "FEDERIS_KEYCLOAK_ISSUER"
    | "FEDERIS_KEYCLOAK_AUDIENCE"
    | "FEDERIS_AUTH_TIMEOUT_MS"
  >,
  overrides?: {
    fetcher?: typeof fetch;
  }
): AuthVerifier =>
  config.FEDERIS_AUTH_MODE === "keycloak"
    ? new KeycloakJwtVerifier({
        jwksUrl: config.FEDERIS_KEYCLOAK_JWKS_URL,
        timeoutMs: config.FEDERIS_AUTH_TIMEOUT_MS,
        ...(overrides?.fetcher ? { fetcher: overrides.fetcher } : {}),
        ...(config.FEDERIS_KEYCLOAK_ISSUER
          ? { issuer: config.FEDERIS_KEYCLOAK_ISSUER }
          : {}),
        ...(config.FEDERIS_KEYCLOAK_AUDIENCE
          ? { audience: config.FEDERIS_KEYCLOAK_AUDIENCE }
          : {})
      })
    : new DisabledAuthVerifier();
