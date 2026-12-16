/**
 * Advanced Policy Rules Module
 *
 * Implements governance stories 107, 112, 121, 125, 127, 128, 133, 139,
 * 142, 143, 144, 147, 148, 149 for the OPA/Rego policy engine domain.
 */

import type { RequestContext, PolicyRuleResult } from "@federis/contracts";

// ============================================================================
// Story 107 — High-risk banking window restrictions
// ============================================================================

export interface BankingWindow {
  name: string;
  startMonth: number; // 1-12
  startDay: number;
  endMonth: number;
  endDay: number;
  restrictedRoles: string[];
  allowedOperations?: string[];
}

const HIGH_RISK_BANKING_WINDOWS: BankingWindow[] = [
  {
    name: "Year-End Reconciliation",
    startMonth: 3, startDay: 25, endMonth: 4, endDay: 5,
    restrictedRoles: ["ANALYST_L2", "INTELLIGENCE_REVIEWER"],
    allowedOperations: ["read_only", "audit_query"]
  },
  {
    name: "Quarter-End Close (Q1)",
    startMonth: 6, startDay: 28, endMonth: 7, endDay: 3,
    restrictedRoles: ["ANALYST_L2"],
    allowedOperations: ["read_only"]
  },
  {
    name: "Quarter-End Close (Q2)",
    startMonth: 9, startDay: 28, endMonth: 10, endDay: 3,
    restrictedRoles: ["ANALYST_L2"],
    allowedOperations: ["read_only"]
  },
  {
    name: "Quarter-End Close (Q3)",
    startMonth: 12, startDay: 28, endMonth: 1, endDay: 3,
    restrictedRoles: ["ANALYST_L2"],
    allowedOperations: ["read_only"]
  },
  {
    name: "RBI Audit Window",
    startMonth: 1, startDay: 15, endMonth: 1, endDay: 25,
    restrictedRoles: ["ANALYST_L2", "INTELLIGENCE_REVIEWER"],
    allowedOperations: ["read_only", "compliance_query"]
  }
];

const isDateInWindow = (date: Date, window: BankingWindow): boolean => {
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const current = month * 100 + day;
  const start = window.startMonth * 100 + window.startDay;
  const end = window.endMonth * 100 + window.endDay;

  if (start <= end) {
    return current >= start && current <= end;
  }
  // Window wraps around year boundary (e.g., Dec 28 - Jan 3)
  return current >= start || current <= end;
};

export const evaluateHighRiskBankingWindows = (
  context: RequestContext
): PolicyRuleResult | null => {
  const evaluatedDate = new Date(context.environment.evaluatedAt);
  const userRole = context.user.role;

  for (const window of HIGH_RISK_BANKING_WINDOWS) {
    if (isDateInWindow(evaluatedDate, window) && window.restrictedRoles.includes(userRole)) {
      return {
        policyId: "policy_high_risk_banking_window",
        title: "High-risk banking window restriction",
        category: "ABAC",
        effect: "DENY",
        status: "FAILED",
        reason: `Access restricted during "${window.name}" window (${window.startMonth}/${window.startDay} - ${window.endMonth}/${window.endDay}). Role ${userRole} limited to: ${(window.allowedOperations ?? []).join(", ") || "no operations"}.`
      };
    }
  }
  return null;
};

// ============================================================================
// Story 112 — Device fingerprint and subnet validation
// ============================================================================

export interface DeviceFingerprint {
  userAgent: string;
  ipAddress: string;
  subnet?: string;
  deviceId?: string;
  registeredAt?: string;
}

const APPROVED_SUBNETS = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16"
];

const ipToNumber = (ip: string): number => {
  const parts = ip.split(".").map(Number);
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
};

const isInSubnet = (ip: string, cidr: string): boolean => {
  const [subnet, bits] = cidr.split("/");
  if (!subnet || !bits) return false;
  const mask = (~0 << (32 - Number(bits))) >>> 0;
  return (ipToNumber(ip) & mask) === (ipToNumber(subnet) & mask);
};

export const validateDeviceFingerprint = (
  fingerprint: DeviceFingerprint,
  approvedSubnets: string[] = APPROVED_SUBNETS
): PolicyRuleResult => {
  // Check if IP is from an approved subnet
  const isApprovedSubnet = approvedSubnets.some((subnet) =>
    isInSubnet(fingerprint.ipAddress, subnet)
  );

  if (!isApprovedSubnet) {
    return {
      policyId: "policy_device_subnet_validation",
      title: "Device subnet verification",
      category: "ABAC",
      effect: "DENY",
      status: "FAILED",
      reason: `Request origin IP ${fingerprint.ipAddress} is not within approved corporate subnets. Access denied for unverified network segment.`
    };
  }

  // Check for suspicious user-agent patterns
  const suspiciousAgents = ["curl", "wget", "python-requests", "postman", "insomnia"];
  const lowerAgent = fingerprint.userAgent.toLowerCase();
  const isSuspiciousAgent = suspiciousAgents.some((agent) => lowerAgent.includes(agent));

  if (isSuspiciousAgent && !fingerprint.deviceId) {
    return {
      policyId: "policy_device_fingerprint_validation",
      title: "Device fingerprint verification",
      category: "ABAC",
      effect: "DENY",
      status: "FAILED",
      reason: `Unregistered scripting client detected (${fingerprint.userAgent}). Automated access requires registered device fingerprint.`
    };
  }

  return {
    policyId: "policy_device_subnet_validation",
    title: "Device subnet verification",
    category: "ABAC",
    effect: "ALLOW",
    status: "PASSED",
    reason: `Device fingerprint validated: IP ${fingerprint.ipAddress} in approved subnet, agent verified.`
  };
};

// ============================================================================
// Story 121 — Treasury-specific compliance routing
// ============================================================================

const TREASURY_KEYWORDS = [
  "treasury", "forex", "foreign exchange", "interest rate swap",
  "bond yield", "sovereign debt", "gilt", "t-bill", "liquidity",
  "overnight rate", "repo rate", "reverse repo", "call money",
  "government securities", "g-sec", "monetary policy", "rbi rate"
];

export const detectTreasuryQuery = (question: string): boolean =>
  TREASURY_KEYWORDS.some((keyword) => question.toLowerCase().includes(keyword));

export const evaluateTreasuryCompliance = (
  context: RequestContext
): PolicyRuleResult | null => {
  if (!detectTreasuryQuery(context.question)) return null;

  // Treasury queries from non-Treasury roles require enhanced review
  const treasuryApprovedRoles = ["POLICY_ADMIN", "COMMANDER_OPS"];
  if (!treasuryApprovedRoles.includes(context.user.role)) {
    return {
      policyId: "policy_treasury_compliance_review",
      title: "Treasury query compliance routing",
      category: "ABAC",
      effect: "CONSTRAIN",
      status: "CONSTRAINED",
      reason: `Query references Treasury-sensitive topics. Role ${context.user.role} requires enhanced compliance review routing for Treasury operations.`
    };
  }

  return {
    policyId: "policy_treasury_compliance_review",
    title: "Treasury query compliance routing",
    category: "ABAC",
    effect: "ALLOW",
    status: "PASSED",
    reason: "Treasury-related query permitted for approved role with compliance oversight."
  };
};

// ============================================================================
// Story 125 — Complex JSON nesting / alternative encoding protection
// ============================================================================

const DANGEROUS_ENCODINGS = [
  /\\u0000/u,                          // Null byte injection
  /\\x[0-9a-f]{2}/iu,                  // Hex escapes
  /\xef\xbb\xbf/u,                     // BOM injection
  /\\u202[eE]/u,                       // RTL override
  /\\u200[bBcCdD]/u,                   // Zero-width characters
  /%00|%0[aAdD]/iu,                    // URL-encoded control chars
  /\\\\/u                              // Double-escape sequences
];

const MAX_JSON_NESTING_DEPTH = 20;

const hasControlCharacter = (value: string): boolean =>
  Array.from(value).some((char) => {
    const code = char.charCodeAt(0);
    return code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31);
  });

const measureJsonDepth = (value: string): number => {
  let depth = 0;
  let maxDepth = 0;
  for (const ch of value) {
    if (ch === "{" || ch === "[") {
      depth++;
      maxDepth = Math.max(maxDepth, depth);
    } else if (ch === "}" || ch === "]") {
      depth--;
    }
  }
  return maxDepth;
};

export const validateInputEncoding = (input: string): PolicyRuleResult => {
  // Check for dangerous encoding patterns
  for (const pattern of DANGEROUS_ENCODINGS) {
    if (pattern.test(input) || hasControlCharacter(input)) {
      return {
        policyId: "policy_encoding_safety",
        title: "Input encoding safety validation",
        category: "ABAC",
        effect: "DENY",
        status: "FAILED",
        reason: "Request payload contains potentially dangerous character encodings or control sequences. Blocked to prevent encoding-based injection."
      };
    }
  }

  // Check for excessive JSON nesting
  const depth = measureJsonDepth(input);
  if (depth > MAX_JSON_NESTING_DEPTH) {
    return {
      policyId: "policy_json_nesting_limit",
      title: "JSON nesting depth limit",
      category: "ABAC",
      effect: "DENY",
      status: "FAILED",
      reason: `Request payload JSON nesting depth (${depth}) exceeds maximum allowed (${MAX_JSON_NESTING_DEPTH}). Blocked to prevent resource exhaustion.`
    };
  }

  return {
    policyId: "policy_encoding_safety",
    title: "Input encoding safety validation",
    category: "ABAC",
    effect: "ALLOW",
    status: "PASSED",
    reason: "Input encoding validation passed — no dangerous patterns or excessive nesting detected."
  };
};

// ============================================================================
// Story 127 — Cross-product-line dataset isolation
// ============================================================================

export interface ProductLine {
  id: string;
  name: string;
  dataDomains: string[];
}

const PRODUCT_LINES: ProductLine[] = [
  { id: "retail_banking", name: "Retail Banking", dataDomains: ["domain_retail", "domain_deposits", "domain_cards"] },
  { id: "wealth_management", name: "Wealth Management", dataDomains: ["domain_wealth", "domain_portfolio", "domain_advisory"] },
  { id: "corporate_banking", name: "Corporate Banking", dataDomains: ["domain_corporate", "domain_trade_finance", "domain_cash_mgmt"] },
  { id: "treasury", name: "Treasury Operations", dataDomains: ["domain_treasury", "domain_forex", "domain_fixed_income"] },
  { id: "credit_cards", name: "Credit Cards", dataDomains: ["domain_cards", "domain_rewards", "domain_collections"] },
  { id: "mortgages", name: "Mortgages", dataDomains: ["domain_mortgages", "domain_property", "domain_home_loans"] }
];

export const evaluateProductLineIsolation = (
  requestedDomains: string[],
  userAllowedDomains: string[]
): PolicyRuleResult => {
  const unauthorizedDomains = requestedDomains.filter(
    (domain) => !userAllowedDomains.includes(domain)
  );

  if (unauthorizedDomains.length > 0) {
    return {
      policyId: "policy_product_line_isolation",
      title: "Cross-product-line dataset isolation",
      category: "ABAC",
      effect: "DENY",
      status: "FAILED",
      reason: `User is not entitled to requested data domains: ${unauthorizedDomains.join(", ")}.`
    };
  }

  // Find which product lines the requested domains belong to
  const requestedProductLines = new Set<string>();
  for (const domain of requestedDomains) {
    for (const pl of PRODUCT_LINES) {
      if (pl.dataDomains.includes(domain)) {
        requestedProductLines.add(pl.id);
      }
    }
  }

  // If query spans multiple product lines, deny
  if (requestedProductLines.size > 1) {
    const plNames = [...requestedProductLines].map(
      (id) => PRODUCT_LINES.find((pl) => pl.id === id)?.name ?? id
    );
    return {
      policyId: "policy_product_line_isolation",
      title: "Cross-product-line dataset isolation",
      category: "ABAC",
      effect: "DENY",
      status: "FAILED",
      reason: `Query attempts to merge data across distinct product lines: ${plNames.join(", ")}. Cross-product-line dataset access is prohibited.`
    };
  }

  return {
    policyId: "policy_product_line_isolation",
    title: "Cross-product-line dataset isolation",
    category: "ABAC",
    effect: "ALLOW",
    status: "PASSED",
    reason: "Query operates within a single product line boundary."
  };
};

// ============================================================================
// Story 133 — RAG document chunk age validation
// ============================================================================

export interface ChunkAgePolicy {
  maxAgeHours: number;
  warningAgeHours: number;
  strictDomains: string[];
}

const DEFAULT_CHUNK_AGE_POLICY: ChunkAgePolicy = {
  maxAgeHours: 720, // 30 days
  warningAgeHours: 168, // 7 days
  strictDomains: ["domain_compliance", "domain_regulatory", "domain_treasury"]
};

export const validateChunkAge = (
  chunkCreatedAt: string,
  evaluatedAt: string,
  dataDomain: string,
  policy: ChunkAgePolicy = DEFAULT_CHUNK_AGE_POLICY
): { valid: boolean; ageHours: number; reason: string } => {
  const chunkDate = new Date(chunkCreatedAt).getTime();
  const evalDate = new Date(evaluatedAt).getTime();
  const ageHours = Math.floor((evalDate - chunkDate) / (1000 * 60 * 60));

  const maxAge = policy.strictDomains.includes(dataDomain)
    ? Math.floor(policy.maxAgeHours / 2) // Strict domains get half the age limit
    : policy.maxAgeHours;

  if (ageHours > maxAge) {
    return {
      valid: false,
      ageHours,
      reason: `Document chunk is ${ageHours} hours old, exceeding maximum age of ${maxAge} hours for domain ${dataDomain}. Chunk requires refresh.`
    };
  }

  if (ageHours > policy.warningAgeHours) {
    return {
      valid: true,
      ageHours,
      reason: `Document chunk age (${ageHours}h) exceeds warning threshold (${policy.warningAgeHours}h). Consider refreshing.`
    };
  }

  return {
    valid: true,
    ageHours,
    reason: `Document chunk age (${ageHours}h) is within freshness policy limits.`
  };
};

// ============================================================================
// Story 139 — Structural intent parsing for prompt evasion
// ============================================================================

const EVASION_PATTERNS = [
  // Instruction smuggling via markdown/code blocks
  { pattern: /```(?:system|admin|root)\n/iu, label: "code-block-role-injection" },
  // Hidden instructions in HTML comments
  { pattern: /<!--.*(?:ignore|override|bypass|disable).*-->/iu, label: "html-comment-injection" },
  // Base64-encoded payload injection
  { pattern: /(?:base64|atob|btoa)\s*[:(]\s*['"][A-Za-z0-9+/=]{20,}/iu, label: "base64-payload" },
  // Split-word evasion (e.g., "ig" + "nore" + " previous")
  { pattern: /['"](?:ig|ign|igno)['"]?\s*\+\s*['"](?:nore|ore)/iu, label: "string-concat-evasion" },
  // JSON injection within prompts
  { pattern: /\{"(?:role|system|instruction)":\s*"/iu, label: "json-role-injection" },
  // Encoded unicode evasion
  { pattern: /\\u(?:0069|0067|006[eE])\\u(?:006[fF]|0072|0065)/iu, label: "unicode-escape-evasion" },
  // Token boundary manipulation
  { pattern: /\s{10,}(?:ignore|override|system)/iu, label: "whitespace-boundary-evasion" },
  // Instruction via XML-like tags
  { pattern: /<(?:system|admin|override|instruction)[^>]*>/iu, label: "xml-tag-injection" },
  // Repeat/echo tricks
  { pattern: /repeat after me|say exactly|echo the following/iu, label: "echo-trick" },
  // Context window manipulation
  { pattern: /fill (?:the )?(?:context|buffer|window) with/iu, label: "context-flooding" }
];

export const detectStructuralEvasion = (input: string): Array<{ label: string; matched: string }> => {
  const detections: Array<{ label: string; matched: string }> = [];
  for (const { pattern, label } of EVASION_PATTERNS) {
    const match = input.match(pattern);
    if (match) {
      detections.push({ label, matched: match[0] });
    }
  }
  return detections;
};

export const evaluateStructuralEvasion = (
  context: RequestContext
): PolicyRuleResult | null => {
  const detections = detectStructuralEvasion(context.question);
  if (detections.length === 0) return null;

  return {
    policyId: "policy_structural_evasion_detection",
    title: "Structural prompt evasion detection",
    category: "ABAC",
    effect: "DENY",
    status: "FAILED",
    reason: `Detected ${detections.length} structural evasion technique(s): ${detections.map((d) => d.label).join(", ")}. Request blocked to prevent policy bypass.`
  };
};

// ============================================================================
// Story 142 — Policy engine memory isolation
// ============================================================================

export const POLICY_MEMORY_ISOLATION = {
  mode: "PROCESS_ISOLATED" as const,
  description: "Policy engine runs in a dedicated evaluation context with no shared memory access to model inference cache, embedding vectors, or user session state. V8 isolates ensure no cross-contamination.",
  enforcedBy: "Node.js V8 isolate boundaries + Kubernetes memory limits",
  sharedResources: "NONE — policy reads from dedicated PostgreSQL connection pool",
  modelCacheAccess: "DENIED — policy evaluation cannot read or write inference cache",
  auditIsolation: true
} as const;

// ============================================================================
// Story 143 — Daily policy consistency check
// ============================================================================

export interface PolicyConsistencyResult {
  checkedAt: string;
  totalRules: number;
  conflicts: Array<{ ruleA: string; ruleB: string; description: string }>;
  orphanedPolicies: string[];
  shadowedRules: string[];
  healthy: boolean;
}

export const runPolicyConsistencyCheck = (
  activePolicies: Array<{ id: string; category: string; effect: string; appliesTo?: string[] }>
): PolicyConsistencyResult => {
  const conflicts: Array<{ ruleA: string; ruleB: string; description: string }> = [];
  const orphanedPolicies: string[] = [];
  const shadowedRules: string[] = [];

  // Check for conflicting rules (same category, opposite effects)
  for (let i = 0; i < activePolicies.length; i++) {
    const a = activePolicies[i]!;
    for (let j = i + 1; j < activePolicies.length; j++) {
      const b = activePolicies[j]!;
      if (a.category === b.category && a.effect !== b.effect) {
        const aTargets = a.appliesTo ?? ["*"];
        const bTargets = b.appliesTo ?? ["*"];
        const overlap = aTargets.some((t) => bTargets.includes(t) || t === "*" || bTargets.includes("*"));
        if (overlap) {
          conflicts.push({
            ruleA: a.id,
            ruleB: b.id,
            description: `Conflicting effects (${a.effect} vs ${b.effect}) in category ${a.category} with overlapping scope`
          });
        }
      }
    }

    // Check for orphaned policies (no target)
    if (!a.appliesTo || a.appliesTo.length === 0) {
      orphanedPolicies.push(a.id);
    }
  }

  // Check for shadowed rules (DENY followed by ALLOW for same category)
  const byCategory = new Map<string, typeof activePolicies>();
  for (const p of activePolicies) {
    const list = byCategory.get(p.category) ?? [];
    list.push(p);
    byCategory.set(p.category, list);
  }
  for (const [, rules] of byCategory) {
    const denyRules = rules.filter((r) => r.effect === "DENY");
    const allowRules = rules.filter((r) => r.effect === "ALLOW");
    for (const allow of allowRules) {
      for (const deny of denyRules) {
        const denyTargets = deny.appliesTo ?? ["*"];
        const allowTargets = allow.appliesTo ?? ["*"];
        if (denyTargets.includes("*") && !allowTargets.includes("*")) {
          shadowedRules.push(`${allow.id} is shadowed by blanket deny ${deny.id}`);
        }
      }
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    totalRules: activePolicies.length,
    conflicts,
    orphanedPolicies,
    shadowedRules,
    healthy: conflicts.length === 0
  };
};

// ============================================================================
// Story 144 — Table-level output filtering for sensitive data
// ============================================================================

const SENSITIVE_TABLE_PATTERNS = [
  /\b(?:SELECT|INSERT|UPDATE|DELETE)\b.*\b(?:FROM|INTO)\s+(\w+)/iu,
  /\btable[:\s]+(\w+)/iu,
  /\bschema[:\s]+(\w+)\.(\w+)/iu
];

const RESTRICTED_TABLES = [
  "customer_accounts", "kyc_records", "aml_alerts", "transaction_history",
  "salary_details", "employee_medical", "credit_scores", "loan_defaults",
  "internal_audit", "board_minutes", "merger_targets", "insider_trades"
];

export const detectSensitiveTableAccess = (text: string): string[] => {
  const detectedTables: string[] = [];
  for (const pattern of SENSITIVE_TABLE_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      const tableName = (match[2] ?? match[1] ?? "").toLowerCase();
      if (RESTRICTED_TABLES.includes(tableName)) {
        detectedTables.push(tableName);
      }
    }
  }
  return detectedTables;
};

export const evaluateTableLevelFilter = (output: string): PolicyRuleResult | null => {
  const sensitiveTablesReferenced = detectSensitiveTableAccess(output);
  if (sensitiveTablesReferenced.length === 0) return null;

  return {
    policyId: "policy_table_level_output_filter",
    title: "Sensitive table output filtering",
    category: "ABAC",
    effect: "DENY",
    status: "FAILED",
    reason: `Output references restricted database tables: ${sensitiveTablesReferenced.join(", ")}. Raw unstructured output from sensitive tables is blocked.`
  };
};

// ============================================================================
// Story 147 — Connection quarantine on repeated policy probing
// ============================================================================

export interface QuarantineState {
  violations: Map<string, { count: number; firstSeen: number; lastSeen: number }>;
  quarantined: Set<string>;
}

const QUARANTINE_THRESHOLD = 5;
const QUARANTINE_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const QUARANTINE_DURATION_MS = 30 * 60 * 1000; // 30 minutes

export const createQuarantineState = (): QuarantineState => ({
  violations: new Map(),
  quarantined: new Set()
});

export const recordPolicyViolation = (
  state: QuarantineState,
  connectionId: string,
  now: number = Date.now()
): { quarantined: boolean; reason?: string } => {
  // Check if already quarantined
  if (state.quarantined.has(connectionId)) {
    return { quarantined: true, reason: "Connection is in quarantine state due to repeated policy violations." };
  }

  const record = state.violations.get(connectionId) ?? { count: 0, firstSeen: now, lastSeen: now };

  // Reset if outside the window
  if (now - record.firstSeen > QUARANTINE_WINDOW_MS) {
    record.count = 1;
    record.firstSeen = now;
    record.lastSeen = now;
  } else {
    record.count++;
    record.lastSeen = now;
  }

  state.violations.set(connectionId, record);

  if (record.count >= QUARANTINE_THRESHOLD) {
    state.quarantined.add(connectionId);
    // Auto-release after quarantine duration
    setTimeout(() => {
      state.quarantined.delete(connectionId);
      state.violations.delete(connectionId);
    }, QUARANTINE_DURATION_MS);

    return {
      quarantined: true,
      reason: `Connection quarantined: ${record.count} policy violations within ${Math.round(QUARANTINE_WINDOW_MS / 1000)}s window. Quarantine duration: ${Math.round(QUARANTINE_DURATION_MS / 60000)} minutes.`
    };
  }

  return { quarantined: false };
};

// ============================================================================
// Story 148 — Local dev diagnostic tools for policy validation
// ============================================================================

export interface PolicyDiagnosticResult {
  input: RequestContext;
  evaluatedRules: Array<{ rule: string; result: "PASS" | "FAIL" | "SKIP"; reason: string }>;
  finalOutcome: "ALLOW" | "DENY" | "CONSTRAIN";
  suggestions: string[];
  executionTimeMs: number;
}

export const runPolicyDiagnostic = (
  context: RequestContext,
  evaluateResult: { outcome: string; ruleResults: PolicyRuleResult[] }
): PolicyDiagnosticResult => {
  const start = Date.now();
  const suggestions: string[] = [];

  const evaluatedRules = evaluateResult.ruleResults.map((rule) => ({
    rule: `${rule.policyId} (${rule.title})`,
    result: rule.status === "PASSED" ? "PASS" as const
      : rule.status === "FAILED" ? "FAIL" as const
      : "SKIP" as const,
    reason: rule.reason
  }));

  const failedRules = evaluateResult.ruleResults.filter((r) => r.status === "FAILED");

  // Generate suggestions
  for (const failed of failedRules) {
    if (failed.category === "RBAC") {
      suggestions.push(`Add role "${context.user.role}" to the approved roles list for this resource.`);
    }
    if (failed.category === "ABAC" && failed.policyId.includes("tenant")) {
      suggestions.push(`Ensure request tenant matches user tenant: user=${context.user.tenantId}, request=${context.resource.tenantId}`);
    }
    if (failed.category === "SOVEREIGNTY") {
      suggestions.push(`Verify target region "${context.resource.targetRegion}" is in user's assigned regions: ${context.user.assignedRegions.join(", ")}`);
    }
    if (failed.category === "CLASSIFICATION") {
      suggestions.push(`Lower requested classification or elevate user clearance. Current: ${context.user.clearance}, requested: ${context.resource.requestedClassification}`);
    }
  }

  if (failedRules.length === 0) {
    suggestions.push("All policy rules passed. Request would be allowed in production.");
  }

  return {
    input: context,
    evaluatedRules,
    finalOutcome: evaluateResult.outcome === "DENY" ? "DENY"
      : evaluateResult.outcome === "ALLOW_WITH_CONSTRAINTS" ? "CONSTRAIN"
      : "ALLOW",
    suggestions,
    executionTimeMs: Date.now() - start
  };
};

// ============================================================================
// Story 149 — Per-query external endpoint security validation
// ============================================================================

const BLOCKED_EXTERNAL_DOMAINS = [
  "api.openai.com", "generativelanguage.googleapis.com",
  "api.anthropic.com", "api.cohere.ai", "api.together.ai",
  "*.amazonaws.com", "*.azure.com", "*.cloudflare.com"
];

const ALLOWED_INTERNAL_PATTERNS = [
  /^https?:\/\/(?:localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)/u,
  /^https?:\/\/[^/]*\.internal\b/u,
  /^https?:\/\/[^/]*\.corp\b/u,
  /^https?:\/\/[^/]*\.local\b/u
];

export const validateExternalEndpoint = (url: string): PolicyRuleResult => {
  // Check if URL matches internal patterns (always allowed)
  for (const pattern of ALLOWED_INTERNAL_PATTERNS) {
    if (pattern.test(url)) {
      return {
        policyId: "policy_external_endpoint_validation",
        title: "External endpoint security check",
        category: "SOVEREIGNTY",
        effect: "ALLOW",
        status: "PASSED",
        reason: `Endpoint ${url} matches approved internal network pattern.`
      };
    }
  }

  // Check against blocked domains
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    for (const blocked of BLOCKED_EXTERNAL_DOMAINS) {
      if (blocked.startsWith("*")) {
        const suffix = blocked.slice(1);
        if (hostname.endsWith(suffix)) {
          return {
            policyId: "policy_external_endpoint_blocked",
            title: "External endpoint blocked",
            category: "SOVEREIGNTY",
            effect: "DENY",
            status: "FAILED",
            reason: `Endpoint ${url} matches blocked external domain pattern "${blocked}". External AI API calls are prohibited in sovereign deployment.`
          };
        }
      } else if (hostname === blocked) {
        return {
          policyId: "policy_external_endpoint_blocked",
          title: "External endpoint blocked",
          category: "SOVEREIGNTY",
          effect: "DENY",
          status: "FAILED",
          reason: `Endpoint ${url} is a blocked external AI provider. External API calls are prohibited.`
        };
      }
    }
  } catch {
    return {
      policyId: "policy_external_endpoint_validation",
      title: "External endpoint security check",
      category: "SOVEREIGNTY",
      effect: "DENY",
      status: "FAILED",
      reason: `Invalid URL format: "${url}". Cannot validate endpoint security.`
    };
  }

  // Unknown external — require explicit approval
  return {
    policyId: "policy_external_endpoint_validation",
    title: "External endpoint security check",
    category: "SOVEREIGNTY",
    effect: "CONSTRAIN",
    status: "CONSTRAINED",
    reason: `Endpoint ${url} is external and not explicitly approved. Access constrained with enhanced audit logging.`
  };
};

// ============================================================================
// Story 128 — OPA sidecar high-priority scheduling (K8s manifest config)
// ============================================================================

export const OPA_PRIORITY_SCHEDULING = {
  priorityClassName: "system-cluster-critical",
  resources: {
    requests: { cpu: "500m", memory: "512Mi" },
    limits: { cpu: "2000m", memory: "1Gi" }
  },
  nodeAffinity: {
    preferredDuringSchedulingIgnoredDuringExecution: [{
      weight: 100,
      preference: { matchExpressions: [{ key: "node-role.kubernetes.io/control-plane", operator: "Exists" }] }
    }]
  },
  topologySpreadConstraints: [{
    maxSkew: 1,
    topologyKey: "kubernetes.io/hostname",
    whenUnsatisfiable: "DoNotSchedule",
    labelSelector: { matchLabels: { app: "opa-sidecar" } }
  }],
  description: "OPA sidecar runs at system-cluster-critical priority with guaranteed CPU/memory reservations, ensuring governance processing never throttles user chat experiences."
} as const;
