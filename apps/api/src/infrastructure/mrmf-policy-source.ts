import { readFileSync } from "node:fs";

import {
  BUNDLED_POLICY,
  BUNDLED_POLICY_DATA,
  createPolicyBase,
  type PolicyBase
} from "../domain/mrmf/policy/index.js";
import type { ApiConfig } from "./config.js";
import { loadRedTeamAttackSet, type RedTeamAttackSet } from "./evaluation/evaluation-provider.js";
import { BUNDLED_REQUIREMENT_MATRIX, parseRequirementMatrix, type RequirementMatrix } from "./requirement-matrix.js";
import {
  BUNDLED_GOVERNANCE_ROUTING,
  parseGovernanceRouting,
  type GovernanceRouting
} from "./notifications/routing.js";

// RBI MRMF policy data for this process: the bundled files, or the
// deployment's own (e.g. mounted from a ConfigMap) where configured. Every
// file is validated before the server starts; an unreadable or invalid file
// stops startup rather than running with partial policy.

export type MrmfPolicyData = {
  policy: PolicyBase;
  routing: GovernanceRouting;
  attackSet: RedTeamAttackSet;
  requirementMatrix: RequirementMatrix;
};

type PolicyPaths = Pick<
  ApiConfig,
  | "FEDERIS_MRMF_REGULATORY_PARAMETERS_PATH"
  | "FEDERIS_MRMF_BASELINE_PROFILE_PATH"
  | "FEDERIS_GOVERNANCE_NOTIFICATION_ROUTING_PATH"
  | "FEDERIS_MRMF_RED_TEAM_ATTACK_SET_PATH"
  | "FEDERIS_MRMF_REQUIREMENT_MATRIX_PATH"
>;

const readJsonFile = (path: string, setting: string): unknown => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`${setting}: ${path} could not be read (${error instanceof Error ? error.message : String(error)})`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${setting}: ${path} is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
};

export const loadMrmfPolicyData = (config: PolicyPaths): MrmfPolicyData => {
  const regulatoryPath = config.FEDERIS_MRMF_REGULATORY_PARAMETERS_PATH;
  const baselinePath = config.FEDERIS_MRMF_BASELINE_PROFILE_PATH;
  const policy =
    regulatoryPath || baselinePath
      ? createPolicyBase({
          regulatory: regulatoryPath
            ? readJsonFile(regulatoryPath, "FEDERIS_MRMF_REGULATORY_PARAMETERS_PATH")
            : BUNDLED_POLICY_DATA.regulatory,
          baseline: baselinePath
            ? readJsonFile(baselinePath, "FEDERIS_MRMF_BASELINE_PROFILE_PATH")
            : BUNDLED_POLICY_DATA.baseline
        })
      : BUNDLED_POLICY;
  const routingPath = config.FEDERIS_GOVERNANCE_NOTIFICATION_ROUTING_PATH;
  const attackSetPath = config.FEDERIS_MRMF_RED_TEAM_ATTACK_SET_PATH;
  return {
    policy,
    routing: routingPath
      ? parseGovernanceRouting(readJsonFile(routingPath, "FEDERIS_GOVERNANCE_NOTIFICATION_ROUTING_PATH"))
      : BUNDLED_GOVERNANCE_ROUTING,
    attackSet: attackSetPath
      ? loadRedTeamAttackSet(readJsonFile(attackSetPath, "FEDERIS_MRMF_RED_TEAM_ATTACK_SET_PATH"))
      : loadRedTeamAttackSet(),
    requirementMatrix: config.FEDERIS_MRMF_REQUIREMENT_MATRIX_PATH
      ? parseRequirementMatrix(
          readJsonFile(config.FEDERIS_MRMF_REQUIREMENT_MATRIX_PATH, "FEDERIS_MRMF_REQUIREMENT_MATRIX_PATH"),
          `FEDERIS_MRMF_REQUIREMENT_MATRIX_PATH: ${config.FEDERIS_MRMF_REQUIREMENT_MATRIX_PATH}`
        )
      : BUNDLED_REQUIREMENT_MATRIX
  };
};

