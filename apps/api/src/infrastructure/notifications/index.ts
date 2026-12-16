import type { ApiConfig } from "../config.js";
import { LogNotificationProvider } from "./log-notification-provider.js";
import type { NotificationLogger, NotificationProvider } from "./notification-provider.js";
import { WebhookNotificationProvider } from "./webhook-notification-provider.js";

export * from "./notification-provider.js";
export { LogNotificationProvider } from "./log-notification-provider.js";
export { WebhookNotificationProvider } from "./webhook-notification-provider.js";
export { GovernanceNotificationRepository } from "./notification-repository.js";
export type { GovernanceNotificationRecord } from "./notification-repository.js";

type NotificationConfig = Pick<
  ApiConfig,
  | "FEDERIS_GOVERNANCE_NOTIFY_PROVIDER"
  | "FEDERIS_GOVERNANCE_WEBHOOK_URL"
  | "FEDERIS_GOVERNANCE_WEBHOOK_SECRET"
  | "FEDERIS_GOVERNANCE_NOTIFY_TIMEOUT_MS"
  | "FEDERIS_GOVERNANCE_WEBHOOK_SIGNATURE_HEADER"
>;

/** The configured provider. Config validation guarantees the webhook settings. */
export const createNotificationProvider = (
  config: NotificationConfig,
  logger: NotificationLogger
): NotificationProvider => {
  if (config.FEDERIS_GOVERNANCE_NOTIFY_PROVIDER === "webhook") {
    if (!config.FEDERIS_GOVERNANCE_WEBHOOK_URL || !config.FEDERIS_GOVERNANCE_WEBHOOK_SECRET) {
      throw new Error("Webhook governance notifications need FEDERIS_GOVERNANCE_WEBHOOK_URL and FEDERIS_GOVERNANCE_WEBHOOK_SECRET.");
    }
    return new WebhookNotificationProvider({
      url: config.FEDERIS_GOVERNANCE_WEBHOOK_URL,
      secret: config.FEDERIS_GOVERNANCE_WEBHOOK_SECRET,
      timeoutMs: config.FEDERIS_GOVERNANCE_NOTIFY_TIMEOUT_MS,
      signatureHeader: config.FEDERIS_GOVERNANCE_WEBHOOK_SIGNATURE_HEADER
    });
  }
  return new LogNotificationProvider(logger);
};
