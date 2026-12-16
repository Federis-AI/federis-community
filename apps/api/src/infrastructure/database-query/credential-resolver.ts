import type { DatabaseCredentialResolver } from "./types.js";

export class UnresolvableCredentialError extends Error {
  constructor(public readonly credentialRef: string, reason: string) {
    super(`Cannot resolve database credential reference "${credentialRef}": ${reason}`);
    this.name = "UnresolvableCredentialError";
  }
}

// Default resolver: credentialRef must be "env:VAR_NAME", read from
// process.env at connection time. Never logged, never returned to a caller,
// never sent to the LLM — only ever used to build a connection string that
// is itself discarded after the pooled client is created.
export class EnvDatabaseCredentialResolver implements DatabaseCredentialResolver {
  async resolve(credentialRef: string): Promise<string> {
    const match = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(credentialRef);
    if (!match) {
      throw new UnresolvableCredentialError(
        credentialRef,
        'expected the form "env:VAR_NAME"'
      );
    }
    const [, varName] = match;
    const value = process.env[varName!];
    if (!value) {
      throw new UnresolvableCredentialError(
        credentialRef,
        `environment variable ${varName} is not set`
      );
    }
    return value;
  }
}

/** Catalog entries created from a Data Connector carry this credentialRef. */
export const connectorCredentialRef = (connectorId: string): string => `connector:${connectorId}`;

export const connectorIdFromCredentialRef = (credentialRef: string): string | undefined =>
  /^connector:(.+)$/u.exec(credentialRef)?.[1];

// Resolves "connector:<id>" from the password stored on that Data Connector
// (the one the admin entered when registering it), so a connector's database
// is queried live with the connector's own credentials — nothing is copied
// into a second store. Every other reference goes to the env resolver.
export class ConnectorAwareCredentialResolver implements DatabaseCredentialResolver {
  constructor(
    private readonly connectorPassword: (connectorId: string) => Promise<string | undefined>,
    private readonly fallback: DatabaseCredentialResolver = new EnvDatabaseCredentialResolver()
  ) {}

  async resolve(credentialRef: string): Promise<string> {
    const connectorId = connectorIdFromCredentialRef(credentialRef);
    if (!connectorId) return this.fallback.resolve(credentialRef);
    const password = await this.connectorPassword(connectorId);
    if (password === undefined) {
      throw new UnresolvableCredentialError(credentialRef, "the data connector no longer exists or has no password");
    }
    return password;
  }
}
