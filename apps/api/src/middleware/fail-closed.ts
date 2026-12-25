// Fail-Closed Error Handler
//
// This is the safety net for the entire platform. Every unhandled exception
// is caught here before it reaches the client. The client NEVER sees:
//   - Stack traces
//   - Internal error messages
//   - Database query text
//   - Service hostnames or connection strings
//   - Any technical detail whatsoever
//
// The client sees: a stable FEDERIS error code + a friendly user message.
// The operator sees: the full exception in the structured log.

import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyError } from "fastify";
import { ErrorCatalogue, sendUserError } from "../infrastructure/error-catalogue.js";

// Sanitise any string to remove potentially sensitive technical content
const sanitiseForClient = (value: unknown): string => {
  if (typeof value !== "string") return "An error occurred.";
  // Strip stack traces, file paths, SQL, connection strings
  return value
    .replace(/at\s+\S+\s+\(\S+:\d+:\d+\)/g, "")      // stack frames
    .replace(/\/.+\.(ts|js|mjs):\d+/g, "")             // file paths
    .replace(/postgresql?:\/\/[^\s]+/gi, "[connection]") // pg connection strings
    .replace(/mysql:\/\/[^\s]+/gi, "[connection]")
    .replace(/mongodb:\/\/[^\s]+/gi, "[connection]")
    .replace(/Error:\s*/i, "")
    .trim()
    .slice(0, 200) || "An error occurred.";
};

// Register the global fail-closed error handler on the Fastify instance
export const registerFailClosedHandler = (app: FastifyInstance): void => {
  app.setErrorHandler(async (error: FastifyError, request, reply) => {
    const requestId = request.id ?? randomUUID();

    // Build a detailed internal log entry — this goes to the structured log ONLY
    const internalDetail = [
      `type=${error.constructor?.name ?? "Error"}`,
      `status=${error.statusCode ?? 500}`,
      `message=${error.message}`,
      ...(error.stack ? [`stack=${error.stack.split("\n").slice(0, 5).join(" | ")}`] : [])
    ].join(" ; ");

    // Increment unhandled error counter
    try {
      app.platform?.metricsRegistry?.incrementCounter("unhandled_errors_total");
    } catch { /* metrics are best-effort */ }

    // Determine the right catalogue key based on status code
    const status = error.statusCode ?? 500;

    // Validation errors (Zod, Fastify schema) — sanitised, no field paths
    if (status === 400 || error.validation || error.name === "ZodError") {
      app.log.warn({ requestId, internalDetail }, "Validation error");
      return reply.status(400).send({
        productName: "Federis AI",
        errorCode: ErrorCatalogue.VALIDATION_INVALID_INPUT.code,
        message: ErrorCatalogue.VALIDATION_INVALID_INPUT.userMessage,
        suggestedAction: ErrorCatalogue.VALIDATION_INVALID_INPUT.suggestedAction,
        requestId,
        timestamp: new Date().toISOString()
      });
    }

    if (status === 401) {
      app.log.warn({ requestId, internalDetail }, "Authentication error");
      return sendUserError(reply, "AUTH_TOKEN_EXPIRED", internalDetail, requestId);
    }

    if (status === 403) {
      app.log.warn({ requestId, internalDetail }, "Authorization error");
      return sendUserError(reply, "AUTH_PERMISSION_DENIED", internalDetail, requestId);
    }

    if (status === 404) {
      return sendUserError(reply, "RESOURCE_NOT_FOUND", internalDetail, requestId);
    }

    if (status === 409) {
      return sendUserError(reply, "RESOURCE_CONFLICT", internalDetail, requestId);
    }

    // Fastify's own bodyLimit rejection (e.g. an upload exceeding a route's
    // raised limit) — without this branch it fell through to the generic
    // 500 below, masking a legitimate "your file is too big" as an
    // "unexpected error".
    if (status === 413) {
      app.log.warn({ requestId, internalDetail }, "Payload too large");
      return sendUserError(reply, "VALIDATION_PAYLOAD_TOO_LARGE", internalDetail, requestId);
    }

    if (status === 429) {
      return sendUserError(reply, "RATE_LIMIT_EXCEEDED", internalDetail, requestId);
    }

    if (status === 503) {
      app.log.error({ requestId, internalDetail }, "Service unavailable");
      return sendUserError(reply, "DATABASE_UNAVAILABLE", internalDetail, requestId);
    }

    // All other errors → UNEXPECTED_ERROR (no technical detail to client)
    app.log.error(
      { requestId, internalDetail, errorCode: "FEDERIS-5000" },
      "Unhandled exception — returning FEDERIS-5000 to client"
    );

    // Auto-create incident for unexpected errors
    try {
      void Promise.resolve(
        app.platform?.auditVault?.append({
          id: `err_${randomUUID()}`,
          requestId,
          traceId: requestId,
          sequence: 0,
          type: "request_received",
          actorUserId: "system",
          occurredAt: new Date().toISOString(),
          summary: `[FEDERIS-5000] Unhandled exception: ${sanitiseForClient(error.message)}`,
          detail: { internalRef: requestId, url: request.url, method: request.method }
        })
      ).catch((auditErr: unknown) => {
        app.log.error({ err: auditErr, requestId }, "Failed to audit unhandled error");
      });
    } catch { /* audit is best-effort here to avoid infinite loop */ }

    return reply.status(500).send({
      productName: "Federis AI",
      errorCode: ErrorCatalogue.UNEXPECTED_ERROR.code,
      message: ErrorCatalogue.UNEXPECTED_ERROR.userMessage,
      suggestedAction: ErrorCatalogue.UNEXPECTED_ERROR.suggestedAction,
      requestId,
      timestamp: new Date().toISOString()
    });
  });

  // Not-found handler
  app.setNotFoundHandler(async (request, reply) => {
    return reply.status(404).send({
      productName: "Federis AI",
      errorCode: ErrorCatalogue.RESOURCE_NOT_FOUND.code,
      message: "The requested resource could not be found.",
      suggestedAction: "Check the URL and try again.",
      requestId: request.id,
      timestamp: new Date().toISOString()
    });
  });
};
