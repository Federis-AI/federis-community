import { resolveControlProfile } from "../../src/domain/mrmf/policy/index.js";

// An organisation whose approved profile makes the fairness and hallucination
// results blocking (BLOCK_ON_FAIL at LOW/MEDIUM, REQUIRE_PASS at HIGH and
// CRITICAL). The baseline keeps them INFORMATIONAL; tests of the blocking
// mechanics use this profile.
export const blockingAssessmentProfile = () =>
  resolveControlProfile({
    byTier: {
      LOW: { fairness: "BLOCK_ON_FAIL", hallucination: "BLOCK_ON_FAIL" },
      MEDIUM: { fairness: "BLOCK_ON_FAIL", hallucination: "BLOCK_ON_FAIL" },
      HIGH: { fairness: "REQUIRE_PASS", hallucination: "REQUIRE_PASS" },
      CRITICAL: { fairness: "REQUIRE_PASS", hallucination: "REQUIRE_PASS" }
    }
  });
