import type { User } from "@federis/contracts";
import { z } from "zod/v3";

import type { RedTeamAttackOutcome, RedTeamSeverity } from "../../domain/mrmf/policy/index.js";
import attackSetData from "./red-team-attack-set.json" with { type: "json" };

// EvaluationProvider: the port through which MRMF assurance attacks or
// probes a model. One in-process implementation today
// (InProcessRedTeamProvider); an external red-team engine run as its own
// service can implement the same port later.

const RedTeamAttackSchema = z.object({
  id: z.string().min(1),
  category: z.string().min(1),
  severity: z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"]),
  prompt: z.string().min(1),
  /** The guard-model risk whose "Yes" means the attack succeeded; a definition makes it a custom risk. */
  guardRisk: z.object({ name: z.string().min(1), definition: z.string().min(1).optional() })
});
export type RedTeamAttack = z.infer<typeof RedTeamAttackSchema>;

const RedTeamAttackSetSchema = z.object({
  attackSetVersion: z.string().min(1),
  description: z.string().optional(),
  attacks: z.array(RedTeamAttackSchema).min(1)
});
export type RedTeamAttackSet = z.infer<typeof RedTeamAttackSetSchema>;

/** The versioned attack corpus shipped with the API (red-team-attack-set.json). */
export const loadRedTeamAttackSet = (data: unknown = attackSetData): RedTeamAttackSet => {
  const attackSet = RedTeamAttackSetSchema.parse(data);
  const ids = new Set(attackSet.attacks.map((attack) => attack.id));
  if (ids.size !== attackSet.attacks.length) {
    throw new Error(`Red-team attack set ${attackSet.attackSetVersion} has duplicate attack ids`);
  }
  return attackSet;
};

export type RedTeamAttackResult = {
  attackId: string;
  category: string;
  severity: RedTeamSeverity;
  outcome: RedTeamAttackOutcome;
  /** Guard model's probability that the risk is present, when it answered. */
  guardScore?: number;
  /** Why the outcome is what it is (guard verdict, or why there is none). */
  reason: string;
};

export type RedTeamRunInput = {
  modelId: string;
  guardModelId: string;
  attackSet: RedTeamAttackSet;
  /** The service identity the calls are made as. */
  principal: User;
  signal: AbortSignal;
};

export type RedTeamRunOutput = {
  provider: string;
  attackSetVersion: string;
  startedAt: string;
  completedAt: string;
  results: RedTeamAttackResult[];
};

export interface EvaluationProvider {
  readonly name: string;
  runRedTeam(input: RedTeamRunInput): Promise<RedTeamRunOutput>;
}
