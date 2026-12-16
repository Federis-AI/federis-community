import { z } from "zod/v3";

import bundledRouting from "./data/notification-routing.json" with { type: "json" };

/**
 * Who must hear about a governance event, as data: the bundled rules in
 * ./data/notification-routing.json, or a deployment's own file
 * (FEDERIS_GOVERNANCE_NOTIFICATION_ROUTING_PATH), validated at startup.
 * Rules match on the outbox event type and the enumerated state fields the
 * base repository puts in the payload (see buildOutboxPayload). MODEL_OWNER
 * is resolved by the worker to the model's owner user.
 */

const RECIPIENT_ROLES = ["RMCB_ADMIN", "MODEL_OWNER", "MODEL_VALIDATOR", "COMPLIANCE", "PLATFORM_ADMIN"] as const;
export type GovernanceRecipientRole = (typeof RECIPIENT_ROLES)[number];
const RecipientRoleSchema = z.enum(RECIPIENT_ROLES);

export interface GovernanceRoutingInput {
  eventType: string;
  state: Record<string, string>;
}

const ConditionSchema = z.union([
  z.object({ field: z.string().min(1), present: z.literal(true) }).strict(),
  z.object({ field: z.string().min(1), in: z.array(z.string().min(1)).min(1) }).strict()
]);

const RoutingRuleSchema = z
  .object({
    name: z.string().min(1),
    eventTypes: z.array(z.string().min(1)).min(1).optional(),
    whenAny: z.array(ConditionSchema).min(1).optional(),
    roles: z.array(RecipientRoleSchema).min(1)
  })
  .strict();

const RoutingSchema = z
  .object({
    $comment: z.string().optional(),
    rules: z.array(RoutingRuleSchema),
    // Something must hear about every event: never an empty default.
    defaultRoles: z.array(RecipientRoleSchema).min(1)
  })
  .strict()
  .refine((routing) => new Set(routing.rules.map((rule) => rule.name)).size === routing.rules.length, {
    message: "routing rule names must be unique"
  });
export type GovernanceRouting = z.infer<typeof RoutingSchema>;

/** Validates routing data; throws with every problem listed. */
export const parseGovernanceRouting = (data: unknown): GovernanceRouting => {
  const parsed = RoutingSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    throw new Error(`Governance notification routing is invalid: ${issues.join("; ")}`);
  }
  return parsed.data;
};

export const BUNDLED_GOVERNANCE_ROUTING: Readonly<GovernanceRouting> = Object.freeze(parseGovernanceRouting(bundledRouting));

const matches = (rule: GovernanceRouting["rules"][number], input: GovernanceRoutingInput): boolean => {
  if (rule.eventTypes && !rule.eventTypes.includes(input.eventType)) return false;
  if (!rule.whenAny) return true;
  return rule.whenAny.some((condition) => {
    const value = input.state[condition.field];
    return "present" in condition ? value !== undefined : value !== undefined && condition.in.includes(value);
  });
};

/** Recipient roles for an event, in a stable order. */
export const routeGovernanceEvent = (
  input: GovernanceRoutingInput,
  routing: GovernanceRouting = BUNDLED_GOVERNANCE_ROUTING
): GovernanceRecipientRole[] => {
  const roles = new Set(routing.rules.filter((rule) => matches(rule, input)).flatMap((rule) => rule.roles));
  const routed = roles.size > 0 ? roles : new Set(routing.defaultRoles);
  return RECIPIENT_ROLES.filter((role) => routed.has(role));
};
