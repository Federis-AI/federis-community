// User invitations: provisioning a user sends them an invitation through
// Keycloak instead of an admin creating the account by hand.
//
// An invitation creates a Keycloak account with no password, then has Keycloak
// e-mail the user an execute-actions link (verify e-mail, set a password). The
// invited user's directory account (department) and their workspace and data
// domain access are assigned up front, under the Keycloak user id — the id a
// first sign-in resolves to (employee-directory.ts JIT provisioning keys users
// by token subject) — so the user has exactly that access when they arrive.
//
// Status: PENDING (recorded) → SENT (Keycloak sent the e-mail) → ACCEPTED (the
// user completed the actions or signed in). FAILED keeps the reason; EXPIRED
// when the link lapsed unused; REVOKED when an admin withdrew it.
//
// federis_user_invitations FORCEs row-level security (migration 0150): every
// query here runs in a transaction that has set app.current_tenant_id.

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import type { KeycloakUserSummary } from "./keycloak-admin.js";

/** The part of the Keycloak admin client an invitation uses. */
export interface InvitationIdentityProvider {
  findUserByEmail(email: string): Promise<KeycloakUserSummary | null>;
  inviteUser(input: {
    username: string;
    email: string;
    firstName?: string;
    lastName?: string;
    requiredActions: string[];
  }): Promise<{ keycloakUserId: string }>;
  sendExecuteActionsEmail(keycloakUserId: string, actions: string[], lifespanSeconds: number): Promise<void>;
  getUser(keycloakUserId: string): Promise<KeycloakUserSummary | null>;
  deleteUser(keycloakUserId: string): Promise<void>;
}

export const INVITATION_ACTIONS = ["VERIFY_EMAIL", "UPDATE_PASSWORD"] as const;

export type InvitationStatus = "PENDING" | "SENT" | "ACCEPTED" | "FAILED" | "EXPIRED" | "REVOKED";

export type Invitation = {
  invitation_id: string;
  tenant_id: string;
  email: string;
  display_name: string;
  dept_id: string | null;
  workspace_ids: string[];
  data_domain_ids: string[];
  keycloak_user_id: string | null;
  status: InvitationStatus;
  last_error: string | null;
  invited_by: string;
  sent_at: string | null;
  expires_at: string | null;
  accepted_at: string | null;
  created_at: string;
  updated_at: string;
};

export type InvitationRequest = {
  email: string;
  displayName: string;
  deptId?: string | null;
  workspaceIds?: string[];
  dataDomainIds?: string[];
  lifespanHours?: number;
};

export class InvitationError extends Error {
  constructor(
    readonly code:
      | "INVALID_ASSIGNMENT"
      | "ALREADY_INVITED"
      | "ACCOUNT_EXISTS"
      | "NOT_FOUND"
      | "NOT_RESENDABLE"
      | "ALREADY_ACCEPTED"
      | "IDENTITY_PROVIDER_NOT_CONFIGURED"
      | "IDENTITY_PROVIDER_FAILED",
    message: string,
    readonly invitation?: Invitation
  ) {
    super(message);
    this.name = "InvitationError";
  }
}

const DEFAULT_LIFESPAN_HOURS = 72;

const withTenant = async <T>(pool: Pool, tenantId: string, operation: (client: PoolClient) => Promise<T>): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

const splitName = (displayName: string): { firstName: string; lastName?: string } => {
  const parts = displayName.trim().split(/\s+/);
  const firstName = parts.shift() ?? displayName.trim();
  return parts.length ? { firstName, lastName: parts.join(" ") } : { firstName };
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class UserInvitationService {
  constructor(
    private readonly pool: Pool,
    private readonly identityProvider: InvitationIdentityProvider | null,
    private readonly options: { defaultModelId?: () => Promise<string | undefined> } = {}
  ) {}

  private async update(
    tenantId: string,
    invitationId: string,
    fields: Partial<Pick<Invitation, "status" | "last_error" | "keycloak_user_id" | "sent_at" | "expires_at" | "accepted_at">>
  ): Promise<Invitation> {
    const entries = Object.entries(fields);
    const assignments = entries.map(([field], index) => `${field} = $${index + 3}`);
    return withTenant(this.pool, tenantId, async (client) => {
      const result = await client.query<Invitation>(
        `UPDATE federis_user_invitations
            SET ${assignments.join(", ")}, updated_at = NOW()
          WHERE tenant_id = $1 AND invitation_id = $2
          RETURNING *`,
        [tenantId, invitationId, ...entries.map(([, value]) => value)]
      );
      return result.rows[0]!;
    });
  }

  async get(tenantId: string, invitationId: string): Promise<Invitation | undefined> {
    return withTenant(this.pool, tenantId, async (client) =>
      (
        await client.query<Invitation>(
          "SELECT * FROM federis_user_invitations WHERE tenant_id = $1 AND invitation_id = $2",
          [tenantId, invitationId]
        )
      ).rows[0]
    );
  }

  async list(tenantId: string, options: { status?: InvitationStatus; limit?: number } = {}): Promise<Invitation[]> {
    return withTenant(this.pool, tenantId, async (client) =>
      (
        await client.query<Invitation>(
          `SELECT * FROM federis_user_invitations
            WHERE tenant_id = $1 AND ($2::text IS NULL OR status = $2)
            ORDER BY created_at DESC
            LIMIT $3`,
          [tenantId, options.status ?? null, Math.min(options.limit ?? 200, 500)]
        )
      ).rows
    );
  }

  /** Records, sends and pre-assigns an invitation. Throws InvitationError. */
  async invite(tenantId: string, actorId: string, input: InvitationRequest): Promise<Invitation> {
    const email = input.email.trim().toLowerCase();
    const workspaceIds = [...new Set(input.workspaceIds ?? [])];
    const dataDomainIds = [...new Set(input.dataDomainIds ?? [])];
    const invitationId = `inv_${randomUUID()}`;

    const pending = await withTenant(this.pool, tenantId, async (client) => {
      const missing: string[] = [];
      if (input.deptId) {
        const dept = await client.query(
          "SELECT 1 FROM federis_departments WHERE tenant_id = $1 AND dept_id = $2 AND status = 'ACTIVE'",
          [tenantId, input.deptId]
        );
        if (!dept.rows[0]) missing.push(`department ${input.deptId}`);
      }
      if (workspaceIds.length) {
        const found = await client.query<{ workspace_id: string }>(
          `SELECT workspace_id FROM federis_workspaces
            WHERE tenant_id = $1 AND workspace_id = ANY($2::text[]) AND status <> 'ARCHIVED'`,
          [tenantId, workspaceIds]
        );
        const known = new Set(found.rows.map((row) => row.workspace_id));
        missing.push(...workspaceIds.filter((id) => !known.has(id)).map((id) => `workspace ${id}`));
      }
      if (dataDomainIds.length) {
        const found = await client.query<{ domain_id: string }>(
          "SELECT domain_id FROM federis_data_domains WHERE tenant_id = $1 AND domain_id = ANY($2::text[])",
          [tenantId, dataDomainIds]
        );
        const known = new Set(found.rows.map((row) => row.domain_id));
        missing.push(...dataDomainIds.filter((id) => !known.has(id)).map((id) => `data domain ${id}`));
      }
      if (missing.length) {
        throw new InvitationError("INVALID_ASSIGNMENT", `Not found in this tenant: ${missing.join(", ")}.`);
      }
      const open = await client.query(
        `SELECT 1 FROM federis_user_invitations
          WHERE tenant_id = $1 AND lower(email) = $2 AND status IN ('PENDING', 'SENT')`,
        [tenantId, email]
      );
      if (open.rows[0]) {
        throw new InvitationError("ALREADY_INVITED", "This address already has an open invitation. Resend it instead.");
      }
      const inserted = await client.query<Invitation>(
        `INSERT INTO federis_user_invitations
           (invitation_id, tenant_id, email, display_name, dept_id, workspace_ids,
            data_domain_ids, status, invited_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, 'PENDING', $8)
         RETURNING *`,
        [
          invitationId,
          tenantId,
          email,
          input.displayName.trim(),
          input.deptId ?? null,
          JSON.stringify(workspaceIds),
          JSON.stringify(dataDomainIds),
          actorId
        ]
      );
      return inserted.rows[0]!;
    });

    if (!this.identityProvider) {
      const failed = await this.update(tenantId, invitationId, {
        status: "FAILED",
        last_error: "Keycloak administration is not configured, so no invitation could be sent."
      });
      throw new InvitationError("IDENTITY_PROVIDER_NOT_CONFIGURED", failed.last_error!, failed);
    }

    let keycloakUserId: string;
    try {
      if (await this.identityProvider.findUserByEmail(email)) {
        const failed = await this.update(tenantId, invitationId, {
          status: "FAILED",
          last_error: "A Keycloak account with this e-mail address already exists."
        });
        throw new InvitationError("ACCOUNT_EXISTS", failed.last_error!, failed);
      }
      ({ keycloakUserId } = await this.identityProvider.inviteUser({
        username: email,
        email,
        ...splitName(pending.display_name),
        requiredActions: [...INVITATION_ACTIONS]
      }));
    } catch (error) {
      if (error instanceof InvitationError) throw error;
      const failed = await this.update(tenantId, invitationId, {
        status: "FAILED",
        last_error: `Keycloak refused to create the account: ${errorText(error)}`
      });
      throw new InvitationError("IDENTITY_PROVIDER_FAILED", failed.last_error!, failed);
    }

    // The account exists from here on: assign the access first, so an e-mail
    // that fails can be resent without losing it.
    await this.preAssign(tenantId, actorId, pending, keycloakUserId);
    return this.send(tenantId, { ...pending, keycloak_user_id: keycloakUserId }, input.lifespanHours);
  }

  private async send(tenantId: string, invitation: Invitation, lifespanHours?: number): Promise<Invitation> {
    const hours = lifespanHours ?? DEFAULT_LIFESPAN_HOURS;
    try {
      await this.identityProvider!.sendExecuteActionsEmail(invitation.keycloak_user_id!, [...INVITATION_ACTIONS], hours * 3600);
    } catch (error) {
      const failed = await this.update(tenantId, invitation.invitation_id, {
        status: "FAILED",
        keycloak_user_id: invitation.keycloak_user_id,
        last_error: `Keycloak could not send the invitation e-mail: ${errorText(error)}`
      });
      throw new InvitationError("IDENTITY_PROVIDER_FAILED", failed.last_error!, failed);
    }
    const now = new Date();
    return this.update(tenantId, invitation.invitation_id, {
      status: "SENT",
      keycloak_user_id: invitation.keycloak_user_id,
      last_error: null,
      sent_at: now.toISOString(),
      expires_at: new Date(now.getTime() + hours * 3_600_000).toISOString()
    });
  }

  // The invited user's directory account and access, under their Keycloak id.
  private async preAssign(tenantId: string, actorId: string, invitation: Invitation, keycloakUserId: string): Promise<void> {
    const defaultModel = await this.options.defaultModelId?.().catch(() => undefined);
    await withTenant(this.pool, tenantId, async (client) => {
      const department = invitation.dept_id
        ? (
            await client.query<{ code: string }>(
              "SELECT code FROM federis_departments WHERE tenant_id = $1 AND dept_id = $2",
              [tenantId, invitation.dept_id]
            )
          ).rows[0]?.code
        : undefined;
      await client.query(
        `INSERT INTO federis_employee_ai_users (
           user_id, display_name, role, tenant_id, workspace_ids, allowed_data_domains,
           region, assigned_regions, department, clearance, allowed_models, status,
           provisioned_by, identity_subject, identity_email, provisioning_source
         ) VALUES ($1, $2, 'ANALYST_L2', $3, '[]'::jsonb, '[]'::jsonb,
           'IN', '["IN"]'::jsonb, $4, 'PUBLIC', $5::jsonb, 'ACTIVE',
           $6, $1, $7, 'INVITATION')
         ON CONFLICT (user_id) DO NOTHING`,
        [
          keycloakUserId,
          invitation.display_name,
          tenantId,
          department ?? "Enterprise AI Users",
          JSON.stringify(defaultModel ? [defaultModel] : []),
          actorId,
          invitation.email
        ]
      );
      for (const workspaceId of invitation.workspace_ids) {
        await client.query(
          `INSERT INTO federis_user_workspaces (tenant_id, user_id, workspace_id, granted_by, granted_at)
           VALUES ($1, $2, $3, $4, NOW()) ON CONFLICT DO NOTHING`,
          [tenantId, keycloakUserId, workspaceId, actorId]
        );
      }
      for (const domainId of invitation.data_domain_ids) {
        await client.query(
          `INSERT INTO federis_user_data_domains (tenant_id, user_id, domain_id, granted_by, granted_at)
           VALUES ($1, $2, $3, $4, NOW()) ON CONFLICT DO NOTHING`,
          [tenantId, keycloakUserId, domainId, actorId]
        );
      }
    });
  }

  /** Sends the e-mail again (a fresh link), or retries an invitation that never reached Keycloak. */
  async resend(tenantId: string, invitationId: string, actorId: string, lifespanHours?: number): Promise<Invitation> {
    const invitation = await this.get(tenantId, invitationId);
    if (!invitation) throw new InvitationError("NOT_FOUND", "Invitation not found.");
    if (!["SENT", "FAILED", "EXPIRED"].includes(invitation.status)) {
      throw new InvitationError("NOT_RESENDABLE", `An invitation that is ${invitation.status} cannot be resent.`, invitation);
    }
    if (!this.identityProvider) {
      throw new InvitationError(
        "IDENTITY_PROVIDER_NOT_CONFIGURED",
        "Keycloak administration is not configured, so no invitation could be sent.",
        invitation
      );
    }
    if (!invitation.keycloak_user_id) {
      // Never reached Keycloak: start over under the same terms.
      await this.update(tenantId, invitationId, { status: "REVOKED", last_error: "Superseded by a new invitation." });
      return this.invite(tenantId, actorId, {
        email: invitation.email,
        displayName: invitation.display_name,
        deptId: invitation.dept_id,
        workspaceIds: invitation.workspace_ids,
        dataDomainIds: invitation.data_domain_ids,
        ...(lifespanHours ? { lifespanHours } : {})
      });
    }
    return this.send(tenantId, invitation, lifespanHours);
  }

  /** Withdraws an invitation that was not accepted, and the account it created. */
  async revoke(tenantId: string, invitationId: string): Promise<Invitation> {
    const invitation = await this.refresh(tenantId, invitationId);
    if (!invitation) throw new InvitationError("NOT_FOUND", "Invitation not found.");
    if (invitation.status === "ACCEPTED") {
      throw new InvitationError(
        "ALREADY_ACCEPTED",
        "This invitation was accepted; deprovision the user instead of revoking it.",
        invitation
      );
    }
    if (invitation.status === "REVOKED") return invitation;
    if (invitation.keycloak_user_id) {
      if (!this.identityProvider) {
        throw new InvitationError(
          "IDENTITY_PROVIDER_NOT_CONFIGURED",
          "Keycloak administration is not configured, so the invited account cannot be removed.",
          invitation
        );
      }
      try {
        await this.identityProvider.deleteUser(invitation.keycloak_user_id);
      } catch (error) {
        throw new InvitationError("IDENTITY_PROVIDER_FAILED", `Keycloak could not remove the account: ${errorText(error)}`, invitation);
      }
      const userId = invitation.keycloak_user_id;
      await withTenant(this.pool, tenantId, async (client) => {
        await client.query("DELETE FROM federis_user_workspaces WHERE tenant_id = $1 AND user_id = $2", [tenantId, userId]);
        await client.query("DELETE FROM federis_user_data_domains WHERE tenant_id = $1 AND user_id = $2", [tenantId, userId]);
        await client.query(
          `DELETE FROM federis_employee_ai_users
            WHERE user_id = $1 AND tenant_id = $2 AND provisioning_source = 'INVITATION'
              AND last_authenticated_at IS NULL`,
          [userId, tenantId]
        );
      });
    }
    return this.update(tenantId, invitationId, { status: "REVOKED" });
  }

  /**
   * Brings one invitation's status up to date: ACCEPTED once Keycloak shows the
   * actions done, EXPIRED once the link lapsed unused, FAILED if the account
   * was removed in Keycloak.
   */
  async refresh(tenantId: string, invitationId: string): Promise<Invitation | undefined> {
    const invitation = await this.get(tenantId, invitationId);
    if (!invitation || invitation.status !== "SENT" || !invitation.keycloak_user_id) return invitation;
    if (this.identityProvider) {
      let account: KeycloakUserSummary | null;
      try {
        account = await this.identityProvider.getUser(invitation.keycloak_user_id);
      } catch {
        return invitation; // keep the last known status when Keycloak cannot be reached
      }
      if (!account) {
        return this.update(tenantId, invitationId, {
          status: "FAILED",
          last_error: "The invited Keycloak account no longer exists."
        });
      }
      const pending = (account.requiredActions ?? []).filter((action) =>
        (INVITATION_ACTIONS as readonly string[]).includes(action)
      );
      if (account.emailVerified && pending.length === 0) {
        return this.update(tenantId, invitationId, { status: "ACCEPTED", accepted_at: new Date().toISOString() });
      }
    }
    if (invitation.expires_at && new Date(invitation.expires_at).getTime() < Date.now()) {
      return this.update(tenantId, invitationId, { status: "EXPIRED" });
    }
    return invitation;
  }
}

/**
 * Marks the open invitation of a Keycloak user ACCEPTED — called when that
 * user signs in. Best effort: a sign-in never fails because of it.
 */
export const markInvitationAccepted = async (pool: Pool, tenantId: string, keycloakUserId: string): Promise<boolean> => {
  try {
    return await withTenant(pool, tenantId, async (client) => {
      const result = await client.query(
        `UPDATE federis_user_invitations
            SET status = 'ACCEPTED', accepted_at = NOW(), updated_at = NOW()
          WHERE tenant_id = $1 AND keycloak_user_id = $2 AND status IN ('PENDING', 'SENT', 'EXPIRED')`,
        [tenantId, keycloakUserId]
      );
      return (result.rowCount ?? 0) > 0;
    });
  } catch {
    return false;
  }
};
