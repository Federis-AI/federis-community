import type { ConsentRegistry, ConsentPurpose } from "./consent-registry.js";
import { sendUserError } from "./error-catalogue.js";
import type { FastifyReply } from "fastify";

/**
 * Enforce DPDP Act 2023 consent before accessing customer PII.
 *
 * Fail-closed: if the consent registry is unavailable, the default is DENY.
 *
 * Returns true if consent is granted; returns false and sends the appropriate
 * error response if consent is absent, withdrawn, expired, or the service is
 * unavailable.
 */
export const enforceConsent = async (
  registry: ConsentRegistry,
  params: { tenantId: string; customerId: string; purpose: ConsentPurpose },
  reply: FastifyReply,
  requestId: string
): Promise<boolean> => {
  const result = await registry.check(params.tenantId, params.customerId, params.purpose);
  if (result.allowed) return true;

  switch (result.reason) {
    case "WITHDRAWN":
      sendUserError(
        reply,
        "CONSENT_WITHDRAWN",
        `Customer ${params.customerId} withdrew consent for ${params.purpose}`,
        requestId
      );
      break;
    case "EXPIRED":
      sendUserError(
        reply,
        "CONSENT_EXPIRED",
        `Consent expired for ${params.customerId}/${params.purpose}`,
        requestId
      );
      break;
    case "SERVICE_UNAVAILABLE":
      sendUserError(
        reply,
        "CONSENT_SERVICE_UNAVAILABLE",
        `Consent registry unavailable — defaulting to deny for ${params.customerId}`,
        requestId
      );
      break;
    default:
      sendUserError(
        reply,
        "CONSENT_REQUIRED",
        `No active consent for ${params.customerId}/${params.purpose}`,
        requestId
      );
  }
  return false;
};
