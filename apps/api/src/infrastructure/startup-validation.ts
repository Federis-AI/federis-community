/**
 * Startup Validation
 *
 * Validates production configuration and fails closed if required
 * dependencies are missing or misconfigured.
 */

import type { ApiConfig } from "./config.js";

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface ProductionRequirement {
  name: string;
  check: (config: ApiConfig) => boolean;
  errorMessage: string;
  critical: boolean;
}

/**
 * Production configuration requirements
 */
const PRODUCTION_REQUIREMENTS: ProductionRequirement[] = [
  {
    name: "postgres_url",
    check: (config) => !!config.FEDERIS_POSTGRES_URL,
    errorMessage:
      "FEDERIS_POSTGRES_URL or FEDERIS_POSTGRES_URL_FILE is required in production. File-backed store is not allowed.",
    critical: true,
  },
  {
    name: "postgres_mode",
    check: (config) => config.FEDERIS_CONTROL_PLANE_STORE_MODE === "postgres",
    errorMessage:
      "FEDERIS_CONTROL_PLANE_STORE_MODE must be 'postgres' in production. Set FEDERIS_CONTROL_PLANE_STORE_MODE=postgres",
    critical: true,
  },
  {
    name: "keycloak_auth",
    check: (config) =>
      config.FEDERIS_AUTH_MODE === "keycloak" &&
      !!config.FEDERIS_KEYCLOAK_JWKS_URL,
    errorMessage:
      "FEDERIS_AUTH_MODE=keycloak and FEDERIS_KEYCLOAK_JWKS_URL are required in production. Local auth bypass is not allowed.",
    critical: true,
  },
  {
    name: "audit_vault_filesystem",
    check: (config) => config.FEDERIS_AUDIT_VAULT_MODE !== "memory",
    errorMessage:
      "FEDERIS_AUDIT_VAULT_MODE must be 'filesystem' in production. In-memory audit vault is not allowed.",
    critical: true,
  },
  {
    name: "audit_signing",
    check: (config) =>
      config.FEDERIS_AUDIT_ANCHOR_SIGNING_MODE === "hmac-sha256" &&
      !!config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY,
    errorMessage:
      "FEDERIS_AUDIT_ANCHOR_SIGNING_MODE is required in production. Use 'hmac-sha256', 'vault-transit', or 'pkcs11'.",
    critical: true,
  },
  {
    name: "policy_engine_opa",
    check: (config) => config.FEDERIS_POLICY_ENGINE_MODE === "opa",
    errorMessage:
      "FEDERIS_POLICY_ENGINE_MODE=opa is required in production. Local policy rules are for demo only.",
    critical: true,
  },
  {
    name: "retrieval_provider",
    check: (config) => config.FEDERIS_RETRIEVAL_PROVIDER_MODE !== "memory",
    errorMessage:
      "FEDERIS_RETRIEVAL_PROVIDER_MODE cannot be 'memory' in production. Configure an external retrieval provider.",
    critical: true,
  },
  {
    name: "external_bootstrap",
    check: (config) => config.FEDERIS_BOOTSTRAP_DATA_MODE === "external",
    errorMessage:
      "FEDERIS_BOOTSTRAP_DATA_MODE must be 'external' in production. Demo bootstrap data is not permitted.",
    critical: true,
  },
  {
    name: "opa_url",
    check: (config) =>
      config.FEDERIS_POLICY_ENGINE_MODE !== "opa" || !!config.FEDERIS_OPA_URL,
    errorMessage:
      "FEDERIS_OPA_URL is required when FEDERIS_POLICY_ENGINE_MODE=opa",
    critical: true,
  },
  {
    name: "rate_limiting",
    check: (config) =>
      config.FEDERIS_RATE_LIMIT_MAX !== undefined &&
      config.FEDERIS_RATE_LIMIT_MAX > 0,
    errorMessage:
      "Rate limiting should be configured in production via FEDERIS_RATE_LIMIT_MAX and FEDERIS_RATE_LIMIT_WINDOW_MS",
    critical: false,
  },
  {
    name: "allowed_origins",
    check: (config) => config.FEDERIS_ALLOWED_ORIGINS !== "*",
    errorMessage:
      "FEDERIS_ALLOWED_ORIGINS should not be '*' in production. Specify explicit origins.",
    critical: false,
  },
];

/**
 * Validate production configuration
 */
export function validateProductionConfig(config: ApiConfig): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Check if production profile is active
  const isProduction = config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo";

  if (!isProduction) {
    // Not production, skip validation
    return { valid: true, errors: [], warnings: [] };
  }

  // Run all production requirements
  for (const requirement of PRODUCTION_REQUIREMENTS) {
    const passed = requirement.check(config);

    if (!passed) {
      if (requirement.critical) {
        errors.push(`[${requirement.name}] ${requirement.errorMessage}`);
      } else {
        warnings.push(`[${requirement.name}] ${requirement.errorMessage}`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Validate startup configuration and throw if invalid
 */
export function assertValidProductionConfig(config: ApiConfig): void {
  const result = validateProductionConfig(config);

  if (!result.valid) {
    const errorMessage = [
      "❌ Production configuration validation failed:",
      "",
      "Critical Errors:",
      ...result.errors.map((err) => `  - ${err}`),
      "",
      result.warnings.length > 0
        ? [
            "Warnings:",
            ...result.warnings.map((warn) => `  - ${warn}`),
            "",
          ].join("\n")
        : "",
      "The API will not start in production mode with these configuration errors.",
      "Either fix the configuration or set FEDERIS_DEPLOYMENT_PROFILE=local-demo for testing.",
      "",
    ]
      .filter(Boolean)
      .join("\n");

    throw new Error(errorMessage);
  }

  // Log warnings if present
  if (result.warnings.length > 0) {
    console.warn("⚠️  Production configuration warnings:");
    for (const warning of result.warnings) {
      console.warn(`  - ${warning}`);
    }
  }
}

/**
 * Validate that secure bootstrap is enabled in production
 */
export function validateSecureBootstrap(config: ApiConfig): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const isProduction = config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo";

  if (!isProduction) {
    return { valid: true, errors: [], warnings: [] };
  }

  // Check if secure bootstrap is required
  if (config.FEDERIS_REQUIRE_SECURE_BOOTSTRAP) {
    // Secure bootstrap validation is handled elsewhere
    // This is just a configuration check
    warnings.push(
      "Secure bootstrap is enabled. Ensure service trust certificates are mounted and valid."
    );
  } else {
    warnings.push(
      "FEDERIS_REQUIRE_SECURE_BOOTSTRAP is not enabled. Consider enabling for production deployments."
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Get validation summary for display
 */
export function getValidationSummary(config: ApiConfig): {
  profile: string;
  productionReady: boolean;
  requirementsChecked: number;
  requirementsPassed: number;
  requirementsFailed: number;
  criticalErrors: number;
  warnings: number;
} {
  const result = validateProductionConfig(config);
  const secureBootstrap = validateSecureBootstrap(config);

  return {
    profile: config.FEDERIS_DEPLOYMENT_PROFILE || "local-demo",
    productionReady: result.valid && secureBootstrap.valid,
    requirementsChecked: PRODUCTION_REQUIREMENTS.length,
    requirementsPassed:
      PRODUCTION_REQUIREMENTS.length - result.errors.length - result.warnings.length,
    requirementsFailed: result.errors.length,
    criticalErrors: result.errors.length,
    warnings: result.warnings.length + secureBootstrap.warnings.length,
  };
}
