import { strictestOversight, type UseCaseOversight } from "../domain/mrmf/policy/index.js";
import { signalGovernanceChange } from "./governance-change-signal.js";
import type { HeldAnswerCase, HoldInput, ResponseReviewRepository, SampleInput } from "./repositories/response-review-repository.js";

// What the query pipeline asks about human review of answers (RBI MRMF
// §§60-61): which oversight governs a model's answers, holding one, and
// sampling released ones for after-the-fact review. The oversight is read
// from the ledger at most once per refresh interval per tenant and model, so
// answering costs no extra query; a failed read throws (fail closed: an
// answer whose oversight is unknown is not returned).

export type GoverningOversight = {
  modelId: string;
  oversight: UseCaseOversight | null;
};

export interface ResponseReviewPort {
  /** Null when the model has no ledger record in the tenant. */
  oversightFor(tenantId: string, catalogModelId: string): Promise<GoverningOversight | null>;
  hold(tenantId: string, input: HoldInput): Promise<HeldAnswerCase>;
  /** Samples a released answer for review with probability `rate`; whether it was sampled. */
  sample(tenantId: string, input: SampleInput, rate: number): Promise<boolean>;
}

// A use case registered, edited or retired through this process takes effect
// at once here (other API processes see it within their refresh interval).
const useCaseEpochs = new Map<string, number>();

/** Tells every gate in this process that `tenantId`'s use cases changed. */
export const useCasesChanged = (tenantId: string): void => {
  useCaseEpochs.set(tenantId, (useCaseEpochs.get(tenantId) ?? 0) + 1);
};

export class CachedResponseReviewGate implements ResponseReviewPort {
  private readonly cache = new Map<string, { at: number; epoch: number; value: GoverningOversight | null }>();

  constructor(
    private readonly repository: Pick<ResponseReviewRepository, "oversightFor" | "hold" | "sample">,
    private readonly refreshIntervalMs: number,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random
  ) {}

  async oversightFor(tenantId: string, catalogModelId: string): Promise<GoverningOversight | null> {
    const key = `${tenantId}\u0000${catalogModelId}`;
    const epoch = useCaseEpochs.get(tenantId) ?? 0;
    const cached = this.cache.get(key);
    if (cached && cached.epoch === epoch && this.now() - cached.at < this.refreshIntervalMs) return cached.value;
    const record = await this.repository.oversightFor(tenantId, catalogModelId);
    const value = record ? { modelId: record.modelId, oversight: strictestOversight(record.useCases) } : null;
    this.cache.set(key, { at: this.now(), epoch, value });
    return value;
  }

  async hold(tenantId: string, input: HoldInput): Promise<HeldAnswerCase> {
    const held = await this.repository.hold(tenantId, input);
    // Reviewers are told now, not at the outbox's next interval.
    signalGovernanceChange(tenantId, "lifecycle");
    return held;
  }

  async sample(tenantId: string, input: SampleInput, rate: number): Promise<boolean> {
    if (rate <= 0 || this.random() >= rate) return false;
    await this.repository.sample(tenantId, input);
    return true;
  }
}
