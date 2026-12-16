export const LICENSE_POLICY_LABEL = {
  ALLOWED: "Allowed",
  EXTERNAL_ONLY: "External only",
  REVIEW_REQUIRED: "Review required"
} as const;

type EngineState = "READY" | "STARTING" | "SCALED_DOWN" | "DOWN" | undefined;

/** A model's measured state on a runtime-engine provider (GET /api/admin/llm-providers). */
export const engineHealth = (state: EngineState): { label: string; tone: "success" | "warning" | "danger" | "neutral" } =>
  state === "READY"
    ? { label: "Ready", tone: "success" }
    : state === "STARTING"
      ? { label: "Starting", tone: "warning" }
      : state === "SCALED_DOWN"
        ? { label: "Scaled down", tone: "neutral" }
        : state === "DOWN"
          ? { label: "Down", tone: "danger" }
          : { label: "Not checked", tone: "neutral" };
