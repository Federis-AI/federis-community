import type { ComponentStatus, ComponentStatusRecord, StatusCheck } from "@federis/contracts";

import type { GovTone } from "../components/governance-ui.js";

// Reading the platform's component statuses: how a status shows, how the
// components group, and what the latest check found.

export const PROBE_CAPABILITY = "/api/admin/component-statuses/:componentId/probe";

export const STATUS_LABEL: Record<ComponentStatus, string> = {
  DEMO: "Demo",
  CONFIGURED: "Configured",
  CONNECTED: "Connected",
  VERIFIED: "Verified",
  DEGRADED: "Degraded",
  UNAVAILABLE: "Unavailable"
};

export const statusPillTone = (status: ComponentStatus): GovTone => {
  switch (status) {
    case "VERIFIED":
      return "success";
    case "CONNECTED":
      return "info";
    case "DEGRADED":
      return "warning";
    case "UNAVAILABLE":
      return "danger";
    default:
      return "neutral";
  }
};

export const checkTone = (status: StatusCheck["status"]): GovTone =>
  status === "PASS" ? "success" : status === "FAIL" ? "danger" : status === "WARNING" ? "warning" : "neutral";

export const TYPE_LABEL: Record<ComponentStatusRecord["componentType"], string> = {
  RETRIEVAL_PROVIDER: "Retrieval providers",
  INFERENCE_PROVIDER: "Inference providers",
  POLICY_ENGINE: "Policy engine",
  AUDIT_VAULT: "Audit vault",
  AUTH_PROVIDER: "Authentication",
  EMBEDDING_PROVIDER: "Embedding providers",
  GUARDRAILS_ENGINE: "Guardrails",
  HALLUCINATION_SHIELD: "Hallucination shield",
  TOKEN_VAULT: "Token vault",
  OBSERVABILITY_SINK: "Observability",
  BACKUP_TARGET: "Backup targets",
  DATA_CONNECTOR: "Data connectors",
  MODEL_REGISTRY: "Model registry",
  CONTROL_PLANE_STORE: "Control plane stores"
};

export type ComponentGroupRows = { type: ComponentStatusRecord["componentType"]; label: string; components: ComponentStatusRecord[] };

/** The components grouped by type, in the order the types first appear. */
export const groupByType = (components: readonly ComponentStatusRecord[]): ComponentGroupRows[] => {
  const groups = new Map<ComponentStatusRecord["componentType"], ComponentStatusRecord[]>();
  for (const component of components) {
    const members = groups.get(component.componentType) ?? [];
    members.push(component);
    groups.set(component.componentType, members);
  }
  return [...groups].map(([type, members]) => ({ type, label: TYPE_LABEL[type] ?? type, components: members }));
};

/** The most recent check a component recorded, if any. */
export const latestCheck = (component: ComponentStatusRecord): StatusCheck | undefined => component.checks[component.checks.length - 1];

/** A component never checked, or checked longer ago than `staleAfterMs`, is not current. */
export const isStale = (component: ComponentStatusRecord, now = Date.now(), staleAfterMs = 24 * 60 * 60 * 1000): boolean =>
  !component.lastCheckedAt || now - new Date(component.lastCheckedAt).getTime() > staleAfterMs;
