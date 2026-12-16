import type { ComponentStatus, ComponentStatusRecord, StatusCheck } from "@federis/contracts";

import type { ServiceHealthChecker } from "./service-health.js";

// Live probes for the System Status page: a component id maps to the
// dependency the platform health checker already watches (same naming
// convention the registry uses to infer a component's type), and a probe runs
// that dependency's real check now.

const DEPENDENCY_PATTERNS: ReadonlyArray<readonly [dependency: string, pattern: RegExp]> = [
  ["database", /postgres|database/],
  ["policyEngine", /opa|policy/],
  ["retrievalEngine", /opensearch|retrieval|qdrant/],
  ["identityProvider", /keycloak|identity|auth/],
  ["inferenceGateway", /vllm|inference|gateway/]
];

/**
 * The health-checker dependency behind a component, when this deployment
 * monitors one. A data connector is a customer's system, never one of these
 * platform dependencies, whatever its id says.
 */
export const resolveProbeDependency = (
  component: Pick<ComponentStatusRecord, "componentId" | "componentType">,
  serviceHealth: Pick<ServiceHealthChecker, "has">
): string | null => {
  if (component.componentType === "DATA_CONNECTOR") return null;
  const id = component.componentId.toLowerCase();
  for (const [dependency, pattern] of DEPENDENCY_PATTERNS) {
    if (pattern.test(id) && serviceHealth.has(dependency)) return dependency;
  }
  return null;
};

export type ComponentProbeOutcome = {
  probed: boolean;
  status: ComponentStatus | null;
  reason: string;
  checks: StatusCheck[];
};

export const probeComponent = async (
  component: Pick<ComponentStatusRecord, "componentId" | "componentType">,
  serviceHealth: Pick<ServiceHealthChecker, "has" | "check">
): Promise<ComponentProbeOutcome> => {
  const checkId = `probe-${Date.now()}`;
  const timestamp = new Date().toISOString();
  const dependency = resolveProbeDependency(component, serviceHealth);
  if (!dependency) {
    return {
      probed: false,
      status: null,
      reason: "No live health check is configured for this component",
      checks: [{ checkId, checkType: "CONNECTIVITY", status: "SKIPPED", message: "No live health check is configured for this component.", timestamp }]
    };
  }
  const result = await serviceHealth.check(dependency);
  if (!result || !result.ok) {
    const error = result?.error ?? "Health check is not registered";
    return {
      probed: true,
      status: "UNAVAILABLE",
      reason: `Live ${dependency} check failed: ${error}`,
      checks: [{ checkId, checkType: "CONNECTIVITY", status: "FAIL", message: error, timestamp, durationMs: result?.durationMs ?? 0 }]
    };
  }
  return {
    probed: true,
    status: "VERIFIED",
    reason: `Live ${dependency} check passed`,
    checks: [{ checkId, checkType: "CONNECTIVITY", status: "PASS", message: `Live ${dependency} check passed.`, timestamp, durationMs: result.durationMs }]
  };
};
