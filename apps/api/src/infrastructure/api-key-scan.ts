import type { Pool } from "pg";

import { scanApiKeys, type ApiKeyAlert, type ApiKeyScanOptions } from "./api-key-store.js";

type Logger = {
  warn: (object: Record<string, unknown>, message: string) => void;
  error: (object: Record<string, unknown>, message: string) => void;
};

type Metrics = { incrementCounter: (name: string, value?: number) => void };

/**
 * The scheduled API key scan: alerts on keys near expiry or unused. Each new
 * alert is stored (federis_api_key_alerts, shown to admins and to a personal
 * key's owner), logged and counted; a condition alerts once.
 */
export class ApiKeyScanScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<ApiKeyAlert[]> | undefined;

  constructor(
    private readonly options: {
      pool: Pool;
      logger: Logger;
      metrics: Metrics;
      intervalMs: number;
      thresholds: Omit<ApiKeyScanOptions, "now">;
    }
  ) {}

  /** One scan now. A scan already running is joined, not repeated. */
  async runOnce(now?: Date): Promise<ApiKeyAlert[]> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        const alerts = await scanApiKeys(this.options.pool, {
          ...this.options.thresholds,
          ...(now ? { now } : {})
        });
        this.options.metrics.incrementCounter("api_key_scans_total");
        for (const alert of alerts) {
          this.options.metrics.incrementCounter(
            alert.alertType === "EXPIRING" ? "api_key_expiry_alerts_total" : "api_key_unused_alerts_total"
          );
          this.options.logger.warn(
            { keyId: alert.keyId, tenantId: alert.tenantId, alertType: alert.alertType, detail: alert.detail },
            alert.alertType === "EXPIRING" ? "api_key.expiring" : "api_key.unused"
          );
        }
        return alerts;
      } catch (error) {
        this.options.metrics.incrementCounter("api_key_scan_failures_total");
        this.options.logger.error({ err: error }, "api_key.scan_failed");
        return [];
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  start(): void {
    if (this.options.intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.runOnce(), this.options.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }
}
