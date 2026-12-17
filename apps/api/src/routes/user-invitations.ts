import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod/v3";

import { requireRoles } from "./access-control.js";
import { deployableDefaultEmployeeModel } from "./model-approval.js";
import { KeycloakAdminClient } from "../infrastructure/keycloak-admin.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";
import {
  InvitationError,
  UserInvitationService,
  type Invitation,
  type InvitationIdentityProvider
} from "../infrastructure/user-invitations.js";

type FastifyWithPg = FastifyInstance & { pg?: { pool?: Pool } };

/**
 * User invitation routes. Provisioning a user here sends them an invitation
 * through Keycloak (see infrastructure/user-invitations.ts); the admin console
 * shows each invitation's status.
 *
 *   POST   /api/admin/users/invitations             invite (department, workspaces, data domains)
 *   GET    /api/admin/users/invitations             list, statuses refreshed from Keycloak
 *   GET    /api/admin/users/invitations/:id         one, refreshed
 *   POST   /api/admin/users/invitations/:id/resend  a fresh e-mail link
 *   DELETE /api/admin/users/invitations/:id         revoke (removes the unused account)
 */

const InviteSchema = z.object({
  email: z.string().trim().email().max(320),
  display_name: z.string().trim().min(1).max(200),
  dept_id: z.string().min(1).nullable().optional(),
  workspace_ids: z.array(z.string().min(1)).max(50).optional(),
  data_domain_ids: z.array(z.string().min(1)).max(50).optional(),
  lifespan_hours: z.number().int().min(1).max(720).optional()
});

const ResendSchema = z.object({ lifespan_hours: z.number().int().min(1).max(720).optional() }).optional();

const ListQuerySchema = z.object({
  status: z.enum(["PENDING", "SENT", "ACCEPTED", "FAILED", "EXPIRED", "REVOKED"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional()
});

const tenantIdFor = (request: FastifyRequest): string =>
  request.user?.tenantId ?? request.user?.tenant_id ?? installationTenant(request.server.config);

const STATUS_FOR: Record<InvitationError["code"], number> = {
  INVALID_ASSIGNMENT: 400,
  ALREADY_INVITED: 409,
  ACCOUNT_EXISTS: 409,
  NOT_FOUND: 404,
  NOT_RESENDABLE: 409,
  ALREADY_ACCEPTED: 409,
  IDENTITY_PROVIDER_NOT_CONFIGURED: 503,
  IDENTITY_PROVIDER_FAILED: 502
};

const sendInvitationError = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
  if (error instanceof InvitationError) {
    return reply.code(STATUS_FOR[error.code]).send({
      success: false,
      errorCode: error.code,
      message: error.message,
      ...(error.invitation ? { data: error.invitation } : {}),
      requestId: request.id
    });
  }
  request.log.error(error, "user invitation failed");
  return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
};

const invalidRequest = (reply: FastifyReply) =>
  reply.code(400).send({
    success: false,
    errorCode: "FEDERIS-4040",
    message: "One or more fields contain invalid values. Please check your input and try again."
  });

/** The Keycloak admin client, when Keycloak is the identity provider and an admin login is configured. */
const configuredKeycloak = (app: FastifyInstance): InvitationIdentityProvider | null => {
  if (app.config.FEDERIS_AUTH_MODE !== "keycloak") return null;
  const client = new KeycloakAdminClient(app.config);
  return client.isConfigured ? client : null;
};

export async function userInvitationRoutes(
  app: FastifyInstance,
  options: { identityProvider?: InvitationIdentityProvider | null }
) {
  const pool = (app as FastifyWithPg).pg?.pool;
  if (!pool) {
    app.log.debug("User invitation routes skipped: PostgreSQL not configured");
    return;
  }
  const service = new UserInvitationService(
    pool,
    options.identityProvider !== undefined ? options.identityProvider : configuredKeycloak(app),
    { defaultModelId: () => deployableDefaultEmployeeModel(app) }
  );

  app.addHook("preHandler", requireRoles(["PLATFORM_ADMIN"], "user invitations"));

  app.post("/api/admin/users/invitations", async (request, reply) => {
    const parsed = InviteSchema.safeParse(request.body);
    if (!parsed.success) return invalidRequest(reply);
    try {
      const invitation = await service.invite(tenantIdFor(request), request.user.sub, {
        email: parsed.data.email,
        displayName: parsed.data.display_name,
        deptId: parsed.data.dept_id ?? null,
        workspaceIds: parsed.data.workspace_ids ?? [],
        dataDomainIds: parsed.data.data_domain_ids ?? [],
        ...(parsed.data.lifespan_hours ? { lifespanHours: parsed.data.lifespan_hours } : {})
      });
      return reply.code(201).send({ success: true, data: invitation });
    } catch (error) {
      return sendInvitationError(request, reply, error);
    }
  });

  app.get("/api/admin/users/invitations", async (request, reply) => {
    const parsed = ListQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) return invalidRequest(reply);
    try {
      const tenantId = tenantIdFor(request);
      const invitations = await service.list(tenantId, parsed.data);
      const refreshed: Invitation[] = [];
      for (const invitation of invitations) {
        refreshed.push(
          invitation.status === "SENT" ? ((await service.refresh(tenantId, invitation.invitation_id)) ?? invitation) : invitation
        );
      }
      return reply.send({ success: true, data: refreshed });
    } catch (error) {
      return sendInvitationError(request, reply, error);
    }
  });

  app.get("/api/admin/users/invitations/:invitation_id", async (request, reply) => {
    const { invitation_id } = request.params as { invitation_id: string };
    try {
      const invitation = await service.refresh(tenantIdFor(request), invitation_id);
      if (!invitation) return reply.code(404).send({ success: false, error: "Invitation not found" });
      return reply.send({ success: true, data: invitation });
    } catch (error) {
      return sendInvitationError(request, reply, error);
    }
  });

  app.post("/api/admin/users/invitations/:invitation_id/resend", async (request, reply) => {
    const { invitation_id } = request.params as { invitation_id: string };
    const parsed = ResendSchema.safeParse(request.body ?? undefined);
    if (!parsed.success) return invalidRequest(reply);
    try {
      const invitation = await service.resend(
        tenantIdFor(request),
        invitation_id,
        request.user.sub,
        parsed.data?.lifespan_hours
      );
      return reply.send({ success: true, data: invitation });
    } catch (error) {
      return sendInvitationError(request, reply, error);
    }
  });

  app.delete("/api/admin/users/invitations/:invitation_id", async (request, reply) => {
    const { invitation_id } = request.params as { invitation_id: string };
    try {
      const invitation = await service.revoke(tenantIdFor(request), invitation_id);
      return reply.send({ success: true, data: invitation });
    } catch (error) {
      return sendInvitationError(request, reply, error);
    }
  });
}
