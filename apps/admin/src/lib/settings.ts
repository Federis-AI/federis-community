import type { ConfigCheck, ConfigTestTarget, PlatformConfig } from "./api.js";
import type { GovTone } from "../components/governance-ui.js";

// What the Settings page shows of the running deployment, and how it reads a
// check's result.

export const CONFIG_TEST_CAPABILITY = "/api/admin/config/test";
export const EGRESS_CAPABILITY = "/api/admin/egress/policy";

export type ConfigField = { key: string; label: string; help: string };
export type ConfigSection = {
  id: string;
  title: string;
  description: string;
  targets: ConfigTestTarget[];
  testLabel: string;
  fields: ConfigField[];
};

export const CONFIG_SECTIONS: readonly ConfigSection[] = [
  {
    id: "identity",
    title: "Identity & Access Manager",
    description: "How the API verifies who is signing in.",
    targets: ["identity"],
    testLabel: "Test identity provider",
    fields: [
      { key: "FEDERIS_AUTH_MODE", label: "Authentication mode", help: "How the API authenticates requests." },
      { key: "FEDERIS_KEYCLOAK_ISSUER", label: "Issuer URL", help: "The realm the API trusts tokens from." },
      { key: "FEDERIS_KEYCLOAK_AUDIENCE", label: "Audience", help: "The audience a token must carry." },
      { key: "FEDERIS_KEYCLOAK_JWKS_URL", label: "Signing keys URL (JWKS)", help: "Where the API fetches the realm's public keys to verify token signatures." }
    ]
  },
  {
    id: "telemetry",
    title: "Telemetry, Observability & Auditing",
    description: "Where traces, model tracking and the audit archive go.",
    targets: ["telemetry"],
    testLabel: "Test collectors",
    fields: [
      { key: "FEDERIS_LLM_OBSERVABILITY_MODE", label: "Trace export", help: "Whether LLM traces are exported over OTLP." },
      { key: "FEDERIS_LLM_OBSERVABILITY_ENDPOINT", label: "OTLP collector endpoint", help: "The OpenTelemetry collector traces are sent to." },
      { key: "FEDERIS_MLFLOW_URL", label: "MLflow tracking server", help: "The model registry and tracking server." },
      { key: "FEDERIS_AUDIT_VAULT_MODE", label: "Audit vault storage", help: "Where the audit ledger is stored." },
      { key: "FEDERIS_AUDIT_ARCHIVE_S3_BUCKET", label: "Audit archive bucket", help: "The bucket the audit ledger is archived to." }
    ]
  },
  {
    id: "policy",
    title: "Policy Engine & Guardrails",
    description: "The policy engine and guardrail validator requests pass through.",
    targets: ["policy"],
    testLabel: "Test policy engine",
    fields: [
      { key: "FEDERIS_POLICY_ENGINE_MODE", label: "Policy engine mode", help: "Which policy engine decides requests." },
      { key: "FEDERIS_OPA_URL", label: "OPA server URL", help: "The Open Policy Agent server." },
      { key: "FEDERIS_OPA_POLICY_PATH", label: "Decision path", help: "The OPA path whose decision the API asks for." },
      { key: "FEDERIS_GUARDRAILS_PROVIDER_MODE", label: "Guardrail provider", help: "Which guardrail provider filters prompts and answers." },
      { key: "FEDERIS_GUARDRAILS_ENDPOINT", label: "Guardrail validator endpoint", help: "The guardrail provider's endpoint, when it has one." },
      { key: "FEDERIS_GUARDRAILS_FAIL_CLOSED", label: "Fail closed", help: "Whether a guardrail that cannot answer blocks the request." }
    ]
  },
  {
    id: "inference",
    title: "AI Inference & Vector Storage",
    description: "The model runtimes and the search and vector stores behind retrieval.",
    targets: ["inference", "retrieval"],
    testLabel: "Test runtimes & stores",
    fields: [
      { key: "FEDERIS_INFERENCE_FABRIC_MODE", label: "Inference fabric", help: "How requests reach the model runtimes." },
      { key: "FEDERIS_VLLM_RUNTIME_URL", label: "vLLM runtime URL", help: "The self-hosted vLLM server." },
      { key: "FEDERIS_TRITON_RUNTIME_URL", label: "Triton runtime URL", help: "The NVIDIA Triton server." },
      { key: "FEDERIS_RETRIEVAL_PROVIDER_MODE", label: "Retrieval provider", help: "Which engine retrieval runs on." },
      { key: "FEDERIS_OPENSEARCH_URL", label: "OpenSearch endpoint", help: "The full-text and k-NN search cluster." },
      { key: "FEDERIS_QDRANT_URL", label: "Qdrant endpoint", help: "The vector store." }
    ]
  }
];

export const NOT_CONFIGURED = "Not configured";

export const configValue = (config: PlatformConfig, key: string): string => {
  const value = config[key];
  if (value === undefined || value === null || value === "") return NOT_CONFIGURED;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
};

export const checkTone = (status: ConfigCheck["status"]): GovTone => (status === "PASS" ? "success" : status === "FAIL" ? "danger" : "neutral");

/** The checks of several targets as one list, and whether the whole set passed. */
export const mergeResults = (results: ReadonlyArray<{ ok: boolean; checks: ConfigCheck[] }>): { ok: boolean; checks: ConfigCheck[] } => ({
  ok: results.every((result) => result.ok),
  checks: results.flatMap((result) => result.checks)
});

export const egressModeTone = (mode: string): GovTone => (mode === "permissive" ? "success" : mode === "denylist" ? "danger" : "info");

export const DEFAULT_REGO = `package platform.sovereignty

default allow = false

# Allow a query from inside the operating boundary
allow {
    input.action == "query"
    input.region == "IN"
    input.clearance_level <= 2
}`;

export const DEFAULT_SANDBOX_INPUT = `{
  "action": "query",
  "region": "IN",
  "clearance_level": 2
}`;

/** Reads the sandbox's input box: a JSON object, or why it is not one. */
export const parseSandboxInput = (text: string): { input: Record<string, unknown> } | { error: string } => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "The input must be a JSON object." };
    return { input: parsed as Record<string, unknown> };
  } catch (error) {
    return { error: `The input is not valid JSON: ${error instanceof Error ? error.message : "parse error"}` };
  }
};

export const RBI_DPDP_EXAMPLE = {
  rego: `package platform.sovereignty

default allow = false

# RBI data localisation: financial PII is queried only inside the IN boundary
allow {
    input.action == "query"
    input.region == "IN"
    input.clearance_level <= 2
    input.data_category != "FINANCIAL_PII"
}

allow {
    input.action == "query"
    input.region == "IN"
    input.data_category == "FINANCIAL_PII"
    input.storage_residency == "IN"
}

# DPDP 2023 consent gate
allow {
    input.action == "process_personal_data"
    input.consent_obtained == true
    input.purpose_limitation_declared == true
}`,
  input: `{
  "action": "query",
  "region": "IN",
  "clearance_level": 2,
  "data_category": "FINANCIAL_PII",
  "storage_residency": "IN"
}`
};
