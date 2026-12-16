import { generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { KeycloakJwtVerifier } from "../src/infrastructure/auth-verifier.js";

const encode = (input: unknown): string =>
  Buffer.from(JSON.stringify(input)).toString("base64url");

const jwkFor = (
  publicKey: KeyObject,
  kid: string
): Record<string, unknown> => ({
  ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
  kid,
  alg: "RS256",
  use: "sig"
});

const makeToken = (privateKey: KeyObject, kid: string): string => {
  const header = encode({
    alg: "RS256",
    typ: "JWT",
    kid
  });
  const now = Math.floor(Date.now() / 1000);
  const payload = encode({
    sub: "subject-analyst",
    preferred_username: "analyst_l2_india",
    iss: "http://keycloak.local/realms/federis",
    aud: "federis-ai-api",
    exp: now + 300,
    nbf: now - 10,
    realm_access: {
      roles: ["analyst"]
    }
  });
  const signingInput = `${header}.${payload}`;
  const signature = sign(
    "RSA-SHA256",
    Buffer.from(signingInput),
    privateKey
  ).toString("base64url");

  return `${signingInput}.${signature}`;
};

describe("Federis AI Keycloak JWT verifier", () => {
  it("refreshes JWKS when Keycloak rotates to a new signing key", async () => {
    const oldKeyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rotatedKeyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            keys: [jwkFor(oldKeyPair.publicKey, "old-key")]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            keys: [jwkFor(rotatedKeyPair.publicKey, "rotated-key")]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        )
      );
    const verifier = new KeycloakJwtVerifier({
      jwksUrl:
        "http://keycloak.local/realms/federis/protocol/openid-connect/certs",
      issuer: "http://keycloak.local/realms/federis",
      audience: "federis-ai-api",
      timeoutMs: 750,
      jwksCacheTtlMs: 60_000,
      fetcher
    });

    const principal = await verifier.verifyAuthorizationHeader(
      `Bearer ${makeToken(rotatedKeyPair.privateKey, "rotated-key")}`
    );

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(principal.userId).toBe("analyst_l2_india");
    expect(principal.roles).toContain("analyst");
  });
});
