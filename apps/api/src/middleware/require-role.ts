/**
 * Role enforcement middleware for Fastify routes.
 *
 * Guards mutating endpoints (POST/PUT/PATCH/DELETE) against read-only roles
 * such as AUDIT_OFFICER and ANALYST_L2.
 *
 * Usage:
 *   import { requireWriteAccess } from "../middleware/require-role.js";
 *
 *   // Inside a FastifyPluginAsync:
 *   app.addHook("preHandler", async (request, reply) => {
 *     const method = request.method.toUpperCase();
 *     if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
 *     return requireWriteAccess(app)(request, reply);
 *   });
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Role } from "@federis/contracts";

/**
 * Roles from @federis/contracts that may perform write operations.
 * INTELLIGENCE_REVIEWER is read-only in the context of admin writes.
 */
const CONTRACTS_WRITE_ROLES: Role[] = ["POLICY_ADMIN", "COMMANDER_OPS"];

/**
 * Additional platform-level roles (from OperationsActorRole / Keycloak realm)
 * that are also permitted to write.
 */
const PLATFORM_WRITE_ROLES = ["PLATFORM_ADMIN", "ADMIN", "DEVOPS"] as const;

type PlatformWriteRole = (typeof PLATFORM_WRITE_ROLES)[number];

/** All role strings that are allowed to perform mutating operations. */
const WRITE_ALLOWED_ROLES: ReadonlyArray<Role | PlatformWriteRole> = [
  ...CONTRACTS_WRITE_ROLES,
  ...PLATFORM_WRITE_ROLES
];

/**
 * Normalizes an arbitrary role string to uppercase and replaces dashes/spaces
 * with underscores so that "audit-officer", "AUDIT_OFFICER", and "audit officer"
 * all compare as equal.
 */
const normalizeRole = (role: string): string =>
  role.trim().replaceAll("-", "_").replaceAll(" ", "_").toUpperCase();

const literalRoleGates = new WeakMap<object, readonly string[]>();

/**
 * The exact (normalised) role names a requireRole gate admits, so the
 * capability list can report what the gate enforces and no more — unlike
 * requireRoles, requireRole accepts no aliases.
 */
export const literalRoleGateOf = (handler: unknown): readonly string[] | undefined =>
  typeof handler === "function" ? literalRoleGates.get(handler) : undefined;

/**
 * Returns a Fastify preHandler that allows the request only when the
 * authenticated principal holds at least one of the supplied roles.
 *
 * Roles are matched case-insensitively and dash/underscore-normalised.
 *
 * @param _app   The Fastify instance (reserved for future use, e.g. metrics).
 * @param roles  One or more role strings to accept.
 */
export const requireRole = (_app: FastifyInstance, ...roles: ReadonlyArray<string>) => {
  const gate = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const principal = request.authPrincipal;
    if (!principal) {
      return reply.status(401).send({
        productName: "Federis AI",
        error: "Authentication required."
      });
    }

    const normalizedAllowed = new Set(roles.map(normalizeRole));
    const hasRole = principal.roles.some((r) =>
      normalizedAllowed.has(normalizeRole(r))
    );

    if (!hasRole) {
      return reply.status(403).send({
        productName: "Federis AI",
        error:
          "Your role does not permit write operations on this resource. " +
          "AUDIT_OFFICER and ANALYST_L2 have read-only access."
      });
    }
  };
  literalRoleGates.set(gate, roles.map(normalizeRole));
  return gate;
};

/**
 * Convenience preHandler factory: blocks write operations for read-only roles
 * (AUDIT_OFFICER, ANALYST_L2, INTELLIGENCE_REVIEWER).
 *
 * Apply to every POST / PUT / PATCH / DELETE route on admin-facing surfaces
 * by adding an scoped preHandler hook at the plugin level:
 *
 *   app.addHook("preHandler", async (request, reply) => {
 *     const method = request.method.toUpperCase();
 *     if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
 *     return requireWriteAccess(app)(request, reply);
 *   });
 *
 * Roles permitted to write:
 *   - PLATFORM_ADMIN / ADMIN  (Keycloak platform roles)
 *   - DEVOPS                  (Keycloak platform role)
 *   - POLICY_ADMIN            (@federis/contracts Role)
 *   - COMMANDER_OPS           (@federis/contracts Role)
 *
 * Roles blocked (read-only):
 *   - AUDIT_OFFICER           (@federis/contracts Role)
 *   - ANALYST_L2              (@federis/contracts Role)
 *   - INTELLIGENCE_REVIEWER   (@federis/contracts Role)
 *   - any other unrecognised role
 */
/**
 * The write-access gate as a handler to set on a route's own preHandler, so
 * the capability list can see it (requireWriteAccess builds its gate on each
 * call, which is only enforcement).
 */
export const writeAccessGate = (app: FastifyInstance) => requireRole(app, ...WRITE_ALLOWED_ROLES);

export const requireWriteAccess =
  (app: FastifyInstance) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    requireRole(app, ...WRITE_ALLOWED_ROLES)(request, reply);
