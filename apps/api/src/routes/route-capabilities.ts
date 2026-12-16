import type { RouteOptions } from "fastify";

import { literalRoleGateOf } from "../middleware/require-role.js";
import { holdsRequiredRole, roleGateOf } from "./access-control.js";

// Which state-changing routes a person may call, read from the role gates
// the routes themselves enforce (requireRoles on the route). The console
// shows an action only when its route is in this list, so what it offers
// can never drift from what the API allows. Gates that are not a role
// (ownership, maker-checker, stage) are still decided by the route.

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

type RoleGate = (roles: readonly string[]) => boolean;
type GatedRoute = { operation: string; gates: readonly RoleGate[] };

const normalize = (role: string): string => role.trim().replaceAll("-", "_").replaceAll(" ", "_").toUpperCase();

/** The rule a handler enforces, if it is a role gate: with aliases (requireRoles) or by exact name (requireRole). */
const gateRule = (handler: unknown): RoleGate | undefined => {
  const aliased = roleGateOf(handler);
  if (aliased) return (roles) => holdsRequiredRole(roles, aliased);
  const literal = literalRoleGateOf(handler);
  if (literal) return (roles) => roles.some((role) => literal.includes(normalize(role)));
  return undefined;
};

const handlersOf = (hook: unknown): unknown[] => (Array.isArray(hook) ? hook : hook ? [hook] : []);

export class RouteCapabilities {
  private readonly routes: GatedRoute[] = [];

  /** onRoute hook: remembers each mutating route that has role gates. */
  readonly observe = (route: RouteOptions): void => {
    const gates = [...handlersOf(route.onRequest), ...handlersOf(route.preHandler)]
      .map(gateRule)
      .filter((rule): rule is RoleGate => rule !== undefined);
    if (gates.length === 0) return;
    for (const method of handlersOf(route.method) as string[]) {
      if (MUTATING.has(method)) this.routes.push({ operation: `${method} ${route.url}`, gates });
    }
  };

  /** "METHOD /route/:pattern" of every gated mutating route whose gates all admit `roles`. */
  allowed(roles: readonly string[]): string[] {
    return this.routes.filter((route) => route.gates.every((gate) => gate(roles))).map((route) => route.operation);
  }
}
