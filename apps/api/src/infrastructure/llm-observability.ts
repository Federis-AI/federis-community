import { createHash } from "node:crypto";

import type { QueryResponse } from "@federis/contracts";

import type { LlmObservabilitySink, MetricsRegistry } from "../domain/ports.js";
import type { ApiConfig } from "./config.js";

type OtlpExporterOptions = {
  endpoint: string;
  timeoutMs: number;
  fetcher?: typeof fetch;
};

const redact = (value: string): string =>
  value
    .replace(/\b\d{12,16}\b/g, "[REDACTED_ACCOUNT]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[REDACTED_EMAIL]")
    .replace(/\+?\d[\d\s-]{8,}\d/g, "[REDACTED_PHONE]");

const telemetryId = (
  namespace: string,
  value: string,
  length: number
): string =>
  createHash("sha256")
    .update(`${namespace}:${value}`)
    .digest("hex")
    .slice(0, length);

const traceIdForOtlp = (traceId: string): string =>
  telemetryId("trace", traceId, 32);

const spanIdForOtlp = (requestId: string): string =>
  telemetryId("span", requestId, 16);

export class DisabledLlmObservabilitySink implements LlmObservabilitySink {
  recordQuery(): void {
    // Observability is intentionally disabled for local and air-gapped demos.
  }
}

export class OtlpHttpExporter implements LlmObservabilitySink {
  private readonly fetcher: typeof fetch;

  constructor(
    private readonly options: OtlpExporterOptions,
    private readonly metricsRegistry: MetricsRegistry
  ) {
    this.fetcher = options.fetcher ?? fetch;
  }

  async recordQuery(response: QueryResponse): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs
    );

    try {
      const eventTime = new Date().toISOString();
      const payload = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                {
                  key: "service.name",
                  value: { stringValue: "federis-ai-api" }
                },
                {
                  key: "deployment.environment",
                  value: { stringValue: "sovereign" }
                }
              ]
            },
            scopeSpans: [
              {
                scope: {
                  name: "federis-ai.llm-observability"
                },
                spans: [
                  {
                    traceId: traceIdForOtlp(response.traceId),
                    spanId: spanIdForOtlp(response.requestId),
                    name: "federis-ai.controlled-query",
                    kind: 1,
                    startTimeUnixNano: Date.parse(eventTime) * 1_000_000,
                    endTimeUnixNano:
                      (Date.parse(eventTime) +
                        response.trace.inference.latencyMs) *
                      1_000_000,
                    attributes: [
                      {
                        key: "federis.trace_id",
                        value: { stringValue: response.traceId }
                      },
                      {
                        key: "federis.request_id",
                        value: { stringValue: response.requestId }
                      },
                      {
                        key: "federis.user.id",
                        value: {
                          stringValue:
                            response.trace.policyDecision.requestContext.user.id
                        }
                      },
                      {
                        key: "federis.input",
                        value: {
                          stringValue: redact(
                            response.trace.guardrail.preProcessing
                              .sanitizedQuestion
                          )
                        }
                      },
                      {
                        key: "federis.output",
                        value: { stringValue: redact(response.finalAnswer) }
                      },
                      {
                        key: "federis.final_status",
                        value: { stringValue: response.finalStatus }
                      },
                      {
                        key: "federis.policy_outcome",
                        value: {
                          stringValue: response.trace.policyDecision.outcome
                        }
                      },
                      {
                        key: "federis.sovereignty_lane",
                        value: {
                          stringValue: response.trace.sovereigntyDecision.lane
                        }
                      },
                      {
                        key: "federis.guardrail_action",
                        value: { stringValue: response.trace.guardrail.action }
                      },
                      {
                        key: "federis.hallucination_action",
                        value: {
                          stringValue: response.trace.hallucinationShield.action
                        }
                      },
                      {
                        key: "federis.evidence_score",
                        value: {
                          doubleValue: response.trace.retrieval.evidenceScore
                        }
                      },
                      {
                        key: "federis.provider",
                        value: {
                          stringValue: response.trace.inference.provider
                        }
                      },
                      {
                        key: "federis.model",
                        value: { stringValue: response.trace.inference.model }
                      },
                      {
                        key: "federis.degraded",
                        value: { boolValue: response.trace.inference.degraded }
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      };

      const result = await this.fetcher(this.options.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!result.ok) {
        this.metricsRegistry.incrementCounter(
          "llm_observability_export_failures_total"
        );
        return;
      }

      this.metricsRegistry.incrementCounter("llm_observability_exports_total");
    } catch {
      this.metricsRegistry.incrementCounter(
        "llm_observability_export_failures_total"
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const buildLlmObservabilitySink = (
  config: Pick<
    ApiConfig,
    | "FEDERIS_LLM_OBSERVABILITY_MODE"
    | "FEDERIS_LLM_OBSERVABILITY_ENDPOINT"
    | "FEDERIS_LLM_OBSERVABILITY_TIMEOUT_MS"
  >,
  metricsRegistry: MetricsRegistry,
  overrides?: {
    fetcher?: typeof fetch;
  }
): LlmObservabilitySink =>
  config.FEDERIS_LLM_OBSERVABILITY_MODE === "otlp" &&
  config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT
    ? new OtlpHttpExporter(
        {
          endpoint: config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT,
          timeoutMs: config.FEDERIS_LLM_OBSERVABILITY_TIMEOUT_MS,
          ...(overrides?.fetcher ? { fetcher: overrides.fetcher } : {})
        },
        metricsRegistry
      )
    : new DisabledLlmObservabilitySink();
