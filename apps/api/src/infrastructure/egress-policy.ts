import { randomUUID } from "node:crypto";
import type { ApiConfig } from "./config.js";

export type EgressRule = {
  id: string;
  pattern: string; // hostname, glob (*.example.com), or full URL prefix
  action: "ALLOW" | "DENY";
  reason: string;
  addedBy: string;
  createdAt: string;
};

export type EgressPolicy = {
  mode: "permissive" | "allowlist" | "denylist";
  rules: EgressRule[];
  defaultAction: "ALLOW" | "DENY";
};

export type EgressCheckResult = {
  allowed: boolean;
  url: string;
  matchedRule: EgressRule | null;
  reason: string;
};

/**
 * Match a hostname against a rule pattern.
 * Supports:
 *  - exact hostname  (e.g. "api.openai.com")
 *  - wildcard prefix (e.g. "*.amazonaws.com")
 *  - URL prefix      (e.g. "https://api.example.com/v1")
 */
const matchesPattern = (hostname: string, pattern: string): boolean => {
  const lowerHostname = hostname.toLowerCase();
  const lowerPattern = pattern.toLowerCase();

  // Full URL prefix match — extract host from pattern and compare
  if (lowerPattern.startsWith("http://") || lowerPattern.startsWith("https://")) {
    try {
      const patternHost = new URL(lowerPattern).hostname;
      return lowerHostname === patternHost;
    } catch {
      return false;
    }
  }

  // Wildcard prefix: *.example.com
  if (lowerPattern.startsWith("*.")) {
    const suffix = lowerPattern.slice(1); // ".example.com"
    return lowerHostname === suffix.slice(1) || lowerHostname.endsWith(suffix);
  }

  // Exact hostname match
  return lowerHostname === lowerPattern;
};

export class EgressPolicyEngine {
  private policy: EgressPolicy;

  constructor(policy: EgressPolicy) {
    this.policy = policy;
  }

  check(url: string): EgressCheckResult {
    if (this.policy.mode === "permissive") {
      return { allowed: true, url, matchedRule: null, reason: "Permissive mode: all egress allowed." };
    }

    let hostname: string;
    try {
      hostname = new URL(url).hostname.toLowerCase();
    } catch {
      return {
        allowed: false,
        url,
        matchedRule: null,
        reason: "URL could not be parsed — blocked by default."
      };
    }

    if (this.policy.mode === "allowlist") {
      // DENY unless a rule with action ALLOW matches
      for (const rule of this.policy.rules) {
        if (matchesPattern(hostname, rule.pattern)) {
          const allowed = rule.action === "ALLOW";
          return {
            allowed,
            url,
            matchedRule: rule,
            reason: allowed
              ? `Allowlist rule matched: ${rule.reason}`
              : `Explicit deny rule matched: ${rule.reason}`
          };
        }
      }
      return {
        allowed: false,
        url,
        matchedRule: null,
        reason: "Allowlist mode: no matching ALLOW rule — blocked by default."
      };
    }

    // denylist mode: ALLOW unless a rule with action DENY matches
    for (const rule of this.policy.rules) {
      if (matchesPattern(hostname, rule.pattern)) {
        const allowed = rule.action !== "DENY";
        return {
          allowed,
          url,
          matchedRule: rule,
          reason: allowed
            ? `Explicit allow rule matched: ${rule.reason}`
            : `Denylist rule matched: ${rule.reason}`
        };
      }
    }

    return {
      allowed: this.policy.defaultAction === "ALLOW",
      url,
      matchedRule: null,
      reason:
        this.policy.defaultAction === "ALLOW"
          ? "Denylist mode: no matching DENY rule — allowed by default."
          : "Denylist mode: default action is DENY."
    };
  }

  updatePolicy(policy: EgressPolicy): void {
    this.policy = policy;
  }

  addRule(rule: Omit<EgressRule, "id" | "createdAt">): EgressRule {
    const newRule: EgressRule = {
      ...rule,
      id: randomUUID(),
      createdAt: new Date().toISOString()
    };
    this.policy = { ...this.policy, rules: [...this.policy.rules, newRule] };
    return newRule;
  }

  removeRule(id: string): boolean {
    const before = this.policy.rules.length;
    this.policy = {
      ...this.policy,
      rules: this.policy.rules.filter((rule) => rule.id !== id)
    };
    return this.policy.rules.length < before;
  }

  getPolicy(): EgressPolicy {
    return this.policy;
  }
}

const SOVEREIGN_DENY_RULES: Array<Omit<EgressRule, "id" | "createdAt">> = [
  { pattern: "api.duckduckgo.com", action: "DENY", reason: "Web search — blocked in sovereign profiles.", addedBy: "system" },
  { pattern: "api.search.brave.com", action: "DENY", reason: "Web search — blocked in sovereign profiles.", addedBy: "system" },
  { pattern: "geocoding-api.open-meteo.com", action: "DENY", reason: "Weather geocoding — blocked in sovereign profiles.", addedBy: "system" },
  { pattern: "api.open-meteo.com", action: "DENY", reason: "Weather data — blocked in sovereign profiles.", addedBy: "system" },
  { pattern: "api.openai.com", action: "DENY", reason: "External LLM — blocked in sovereign profiles.", addedBy: "system" },
  { pattern: "huggingface.co", action: "DENY", reason: "Model downloads — blocked in sovereign profiles.", addedBy: "system" },
  { pattern: "*.amazonaws.com", action: "DENY", reason: "AWS services — blocked in sovereign profiles unless Bedrock is explicitly configured.", addedBy: "system" }
];

const stampRules = (
  rules: Array<Omit<EgressRule, "id" | "createdAt">>
): EgressRule[] =>
  rules.map((rule) => ({
    ...rule,
    id: randomUUID(),
    createdAt: new Date().toISOString()
  }));

export const buildEgressPolicy = (config: ApiConfig): EgressPolicy => {
  const profile = config.FEDERIS_DEPLOYMENT_PROFILE;
  const overrideMode = config.FEDERIS_EGRESS_POLICY_MODE;

  // Parse custom rules from config JSON if provided
  let customRules: EgressRule[] = [];
  if (config.FEDERIS_EGRESS_CUSTOM_RULES) {
    try {
      const parsed = JSON.parse(config.FEDERIS_EGRESS_CUSTOM_RULES) as Array<
        Omit<EgressRule, "id" | "createdAt">
      >;
      customRules = stampRules(parsed);
    } catch {
      console.warn("[egress-policy] FEDERIS_EGRESS_CUSTOM_RULES is not valid JSON — ignoring.");
    }
  }

  if (profile === "local-demo") {
    const mode = overrideMode ?? "permissive";
    return {
      mode,
      rules: customRules,
      defaultAction: "ALLOW"
    };
  }

  if (profile === "private-cloud") {
    const sovereignRules = stampRules(SOVEREIGN_DENY_RULES);
    // If Bedrock is configured, remove the *.amazonaws.com deny so Bedrock endpoint is reachable
    const effectiveSovereignRules =
      config.FEDERIS_BEDROCK_MODE === "bedrock"
        ? sovereignRules.filter((rule) => rule.pattern !== "*.amazonaws.com")
        : sovereignRules;

    return {
      mode: overrideMode ?? "denylist",
      rules: [...effectiveSovereignRules, ...customRules],
      defaultAction: "ALLOW"
    };
  }

  // air-gapped or on-prem: denylist, same rules, no AWS exception
  const sovereignRules = stampRules(SOVEREIGN_DENY_RULES);
  return {
    mode: overrideMode ?? "denylist",
    rules: [...sovereignRules, ...customRules],
    defaultAction: "ALLOW"
  };
};
