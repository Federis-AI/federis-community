// Federis AI Enterprise Error Catalogue
//
// RULE: sendUserError() is the ONLY function that sends errors to clients.
// Raw error.message, stack traces, SQL errors, and internal service names
// NEVER cross the API boundary.
//
// Error code ranges:
//   FEDERIS-4001–4009  Authentication & Authorization
//   FEDERIS-4010–4019  AI / Inference governed responses
//   FEDERIS-4020–4029  Rate & Quota
//   FEDERIS-4030–4039  Consent
//   FEDERIS-4040–4049  Validation
//   FEDERIS-5000       Unhandled / unexpected
//   FEDERIS-5001–5009  Inference infrastructure
//   FEDERIS-5010–5019  Data & retrieval infrastructure
//   FEDERIS-5020–5029  Database / storage
//   FEDERIS-5030–5039  Audit & compliance infrastructure

import type { FastifyReply } from "fastify";

type ErrorSeverity = "INFO" | "WARN" | "CRITICAL";

type CatalogueEntry = {
  readonly code: string;
  readonly httpStatus: number;
  readonly userMessage: string;
  readonly suggestedAction: string;
  readonly severity: ErrorSeverity;
};

export const ErrorCatalogue = {
  // ── Authentication & Authorization ───────────────────────────────────────
  AUTH_TOKEN_EXPIRED: {
    code: "FEDERIS-4001",
    httpStatus: 401,
    userMessage: "Your session has expired. Please sign in again to continue.",
    suggestedAction: "Sign in again",
    severity: "INFO"
  },
  AUTH_INSUFFICIENT_CLEARANCE: {
    code: "FEDERIS-4002",
    httpStatus: 403,
    userMessage: "You do not have the required clearance level for this request. Contact your administrator if you believe this is incorrect.",
    suggestedAction: "Contact your administrator",
    severity: "WARN"
  },
  AUTH_ACCOUNT_SUSPENDED: {
    code: "FEDERIS-4003",
    httpStatus: 403,
    userMessage: "Your account has been suspended. Please contact your administrator to restore access.",
    suggestedAction: "Contact your administrator",
    severity: "WARN"
  },
  AUTH_PERMISSION_DENIED: {
    code: "FEDERIS-4004",
    httpStatus: 403,
    userMessage: "You do not have permission to perform this action. If you need access, please contact your administrator.",
    suggestedAction: "Contact your administrator",
    severity: "WARN"
  },
  AUTH_API_KEY_INVALID: {
    code: "FEDERIS-4005",
    httpStatus: 401,
    userMessage: "The API key provided is invalid or has been revoked. Please check your credentials and try again.",
    suggestedAction: "Check your API key or request a new one",
    severity: "WARN"
  },
  AUTH_API_KEY_EXPIRED: {
    code: "FEDERIS-4006",
    httpStatus: 401,
    userMessage: "Your API key has expired. Please generate a new key and update your configuration.",
    suggestedAction: "Generate a new API key",
    severity: "WARN"
  },

  // ── AI / Inference governed responses ────────────────────────────────────
  INFERENCE_NO_GROUNDING: {
    code: "FEDERIS-4010",
    httpStatus: 200,
    userMessage: "I could not find sufficient verified information to answer your question from the connected knowledge sources. Please refine your question or check that the relevant data source is connected.",
    suggestedAction: "Refine your question or check data connections",
    severity: "INFO"
  },
  POLICY_REQUEST_DENIED: {
    code: "FEDERIS-4011",
    httpStatus: 403,
    userMessage: "Your request was not permitted under the current governance policy. If you believe this is incorrect, please submit a policy exception request to your administrator.",
    suggestedAction: "Contact your administrator or submit a policy exception request",
    severity: "WARN"
  },
  GUARDRAIL_BLOCKED_INPUT: {
    code: "FEDERIS-4012",
    httpStatus: 400,
    userMessage: "Your message could not be processed because it was identified as potentially harmful. Please rephrase your question using professional and objective language.",
    suggestedAction: "Rephrase your question",
    severity: "WARN"
  },
  GUARDRAIL_BLOCKED_OUTPUT: {
    code: "FEDERIS-4013",
    httpStatus: 200,
    userMessage: "The response was reviewed and could not be delivered because it did not meet content standards. Please try rephrasing your question or ask a different question.",
    suggestedAction: "Rephrase your question",
    severity: "WARN"
  },
  MODEL_NOT_AVAILABLE: {
    code: "FEDERIS-4014",
    httpStatus: 503,
    userMessage: "The requested AI model is not currently available for your account or request type. Please select a different model or contact your administrator.",
    suggestedAction: "Select a different model or contact your administrator",
    severity: "WARN"
  },
  ANSWER_HELD_FOR_REVIEW: {
    code: "FEDERIS-4017",
    httpStatus: 202,
    userMessage: "This answer needs a reviewer's approval before it can be shared. You will be able to see it once it has been reviewed.",
    suggestedAction: "Check back once the review is complete",
    severity: "INFO"
  },
  MODEL_SUSPENDED: {
    code: "FEDERIS-4016",
    httpStatus: 503,
    userMessage: "This AI model was suspended by model risk governance while answering, so the partial answer has been withdrawn. Please try again with another model.",
    suggestedAction: "Select a different model",
    severity: "WARN"
  },
  SOVEREIGNTY_BOUNDARY_BLOCKED: {
    code: "FEDERIS-4015",
    httpStatus: 403,
    userMessage: "This request cannot be processed because it does not comply with the data sovereignty requirements for your organisation. Please contact your administrator.",
    suggestedAction: "Contact your administrator",
    severity: "WARN"
  },

  // ── Rate & Quota ──────────────────────────────────────────────────────────
  RATE_LIMIT_EXCEEDED: {
    code: "FEDERIS-4020",
    httpStatus: 429,
    userMessage: "You have reached your request limit for this period. Your access will be restored shortly. Contact your administrator to request a higher quota if needed.",
    suggestedAction: "Wait for the limit to reset or contact your administrator",
    severity: "INFO"
  },
  DEPT_BUDGET_EXHAUSTED: {
    code: "FEDERIS-4021",
    httpStatus: 429,
    userMessage: "Your department has exhausted its AI usage allocation for this period. Please contact your department administrator to review your quota.",
    suggestedAction: "Contact your department administrator",
    severity: "WARN"
  },
  CONCURRENT_LIMIT_EXCEEDED: {
    code: "FEDERIS-4022",
    httpStatus: 429,
    userMessage: "Too many requests are being processed at the same time. Please wait a moment and try again.",
    suggestedAction: "Wait a few seconds and retry",
    severity: "INFO"
  },

  // ── Consent ───────────────────────────────────────────────────────────────
  CONSENT_REQUIRED: {
    code: "FEDERIS-4030",
    httpStatus: 403,
    userMessage: "Accessing this information requires customer consent that has not been recorded. Please obtain and record the required consent before proceeding.",
    suggestedAction: "Obtain and record customer consent",
    severity: "WARN"
  },
  CONSENT_WITHDRAWN: {
    code: "FEDERIS-4031",
    httpStatus: 403,
    userMessage: "The customer has withdrawn consent for this type of data access. This request cannot be processed.",
    suggestedAction: "No further action — consent withdrawal is final unless re-granted by the customer",
    severity: "WARN"
  },
  CONSENT_EXPIRED: {
    code: "FEDERIS-4032",
    httpStatus: 403,
    userMessage: "The customer's data sharing consent has expired. A renewed consent must be obtained before proceeding.",
    suggestedAction: "Obtain renewed consent from the customer",
    severity: "WARN"
  },

  // ── Validation ────────────────────────────────────────────────────────────
  VALIDATION_INVALID_INPUT: {
    code: "FEDERIS-4040",
    httpStatus: 400,
    userMessage: "One or more fields contain invalid values. Please check your input and try again.",
    suggestedAction: "Review and correct the highlighted fields",
    severity: "INFO"
  },
  VALIDATION_MISSING_REQUIRED: {
    code: "FEDERIS-4041",
    httpStatus: 400,
    userMessage: "Required information is missing. Please provide all required fields and try again.",
    suggestedAction: "Provide all required fields",
    severity: "INFO"
  },
  VALIDATION_PAYLOAD_TOO_LARGE: {
    code: "FEDERIS-4013",
    httpStatus: 413,
    userMessage: "The request is too large to process. Please reduce the file or payload size and try again.",
    suggestedAction: "Reduce the upload size and retry",
    severity: "INFO"
  },
  RESOURCE_NOT_FOUND: {
    code: "FEDERIS-4044",
    httpStatus: 404,
    userMessage: "The requested item could not be found. It may have been removed or you may not have access to it.",
    suggestedAction: "Verify the item exists and you have access",
    severity: "INFO"
  },
  RESOURCE_CONFLICT: {
    code: "FEDERIS-4049",
    httpStatus: 409,
    userMessage: "This action conflicts with the current state. Please refresh and try again.",
    suggestedAction: "Refresh the page and try again",
    severity: "INFO"
  },

  // ── Unhandled ─────────────────────────────────────────────────────────────
  UNEXPECTED_ERROR: {
    code: "FEDERIS-5000",
    httpStatus: 500,
    userMessage: "An unexpected error occurred. Your request has not been processed. Our team has been notified. Please try again or contact support if the issue persists.",
    suggestedAction: "Retry your request or contact support with your reference ID",
    severity: "CRITICAL"
  },

  // ── Inference infrastructure ──────────────────────────────────────────────
  INFERENCE_SERVICE_UNAVAILABLE: {
    code: "FEDERIS-5001",
    httpStatus: 503,
    userMessage: "The AI processing service is temporarily unavailable. Your request has not been processed. Please try again in a few minutes or contact support if the issue persists.",
    suggestedAction: "Retry in 2-3 minutes",
    severity: "CRITICAL"
  },
  INFERENCE_STREAM_INTERRUPTED: {
    code: "FEDERIS-5002",
    httpStatus: 200,
    userMessage: "The response was interrupted because the AI service connection was lost. The partial response above may be incomplete. Please try your question again.",
    suggestedAction: "Try your question again",
    severity: "CRITICAL"
  },

  // ── Data & retrieval infrastructure ──────────────────────────────────────
  RETRIEVAL_SERVICE_UNAVAILABLE: {
    code: "FEDERIS-5010",
    httpStatus: 503,
    userMessage: "The knowledge retrieval service is temporarily unavailable. Your question cannot be answered from internal data sources at this time. Please try again shortly.",
    suggestedAction: "Retry in 2-3 minutes",
    severity: "CRITICAL"
  },
  CBS_CONNECTION_UNAVAILABLE: {
    code: "FEDERIS-5011",
    httpStatus: 503,
    userMessage: "The core banking data connection is currently unavailable. Live account data cannot be retrieved at this time. Please contact your IT support team.",
    suggestedAction: "Contact IT support",
    severity: "CRITICAL"
  },
  CBS_DATA_PARTIAL: {
    code: "FEDERIS-5012",
    httpStatus: 200,
    userMessage: "This answer is based on partial data. Not all records could be retrieved from the core banking system at this time. Please verify critical figures directly.",
    suggestedAction: "Verify critical figures directly in the core banking system",
    severity: "WARN"
  },

  // ── Database / storage ────────────────────────────────────────────────────
  DATABASE_UNAVAILABLE: {
    code: "FEDERIS-5020",
    httpStatus: 503,
    userMessage: "The platform is experiencing a temporary service disruption. Your request could not be completed. Our team has been notified and is working to restore service.",
    suggestedAction: "Retry in 5 minutes",
    severity: "CRITICAL"
  },
  STORAGE_UNAVAILABLE: {
    code: "FEDERIS-5021",
    httpStatus: 503,
    userMessage: "A storage service is temporarily unavailable. Your file could not be processed at this time. Please try again shortly.",
    suggestedAction: "Retry in 2-3 minutes",
    severity: "CRITICAL"
  },

  // ── Audit & compliance infrastructure ────────────────────────────────────
  AUDIT_VAULT_WRITE_FAILED: {
    code: "FEDERIS-5030",
    httpStatus: 503,
    userMessage: "Your request could not be completed because the audit logging system is temporarily unavailable. All requests must be fully auditable. Please try again shortly.",
    suggestedAction: "Retry in 2-3 minutes",
    severity: "CRITICAL"
  },
  CONSENT_SERVICE_UNAVAILABLE: {
    code: "FEDERIS-5031",
    httpStatus: 503,
    userMessage: "The consent verification service is temporarily unavailable. For data protection compliance, access to personal data has been paused. Please try again shortly.",
    suggestedAction: "Retry in 2-3 minutes",
    severity: "CRITICAL"
  }
} as const satisfies Record<string, CatalogueEntry>;

export type ErrorCatalogueKey = keyof typeof ErrorCatalogue;

// Standard error response shape — the ONLY shape that should be sent to clients
export type FederisErrorResponse = {
  readonly productName: "Federis AI";
  readonly errorCode: string;
  readonly message: string;
  readonly suggestedAction: string;
  readonly requestId: string;
  readonly timestamp: string;
};

// The ONLY function that should send errors to clients.
// internalDetail is logged but NEVER sent to the client.
export const sendUserError = (
  reply: FastifyReply,
  key: ErrorCatalogueKey,
  internalDetail: string,
  requestId?: string
): void => {
  const entry = ErrorCatalogue[key];
  const id = requestId ?? reply.request?.id ?? "unknown";

  // Internal log — full detail, never exposed
  reply.server.log.error(
    { errorCode: entry.code, severity: entry.severity, internalDetail, requestId: id },
    `[${entry.code}] ${key}`
  );

  // Metric
  try {
    reply.server.platform?.metricsRegistry?.incrementCounter(
      entry.httpStatus >= 500 ? "platform_errors_5xx_total" : "platform_errors_4xx_total"
    );
  } catch { /* metrics are best-effort */ }

  const response: FederisErrorResponse = {
    productName: "Federis AI",
    errorCode: entry.code,
    message: entry.userMessage,
    suggestedAction: entry.suggestedAction,
    requestId: id,
    timestamp: new Date().toISOString()
  };

  void reply.status(entry.httpStatus).send(response);
};

// Convenience: check if a value is an ErrorCatalogueKey
export const isErrorKey = (key: string): key is ErrorCatalogueKey =>
  key in ErrorCatalogue;

// Map common HTTP status codes to catalogue keys for the fail-closed middleware
export const httpStatusToDefaultKey = (status: number): ErrorCatalogueKey => {
  if (status === 401) return "AUTH_TOKEN_EXPIRED";
  if (status === 403) return "AUTH_PERMISSION_DENIED";
  if (status === 404) return "RESOURCE_NOT_FOUND";
  if (status === 409) return "RESOURCE_CONFLICT";
  if (status === 429) return "RATE_LIMIT_EXCEEDED";
  if (status === 503) return "DATABASE_UNAVAILABLE";
  return "UNEXPECTED_ERROR";
};
