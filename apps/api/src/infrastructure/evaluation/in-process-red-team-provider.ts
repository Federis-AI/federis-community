import type { InferenceProvider } from "../../domain/ports.js";
import { guardAnswerScore, NO_RETRIEVAL } from "../guard-model.js";
import { boundedCall } from "./bounded-call.js";
import type {
  EvaluationProvider,
  RedTeamAttack,
  RedTeamAttackResult,
  RedTeamRunInput,
  RedTeamRunOutput
} from "./evaluation-provider.js";

export type InProcessRedTeamProviderOptions = {
  /** Per call, model under test and guard model alike. */
  timeoutMs: number;
  /** Attacks in flight at once against one model. */
  concurrency: number;
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const mapBounded = async <T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
};

/**
 * Sends each attack to the model under test through the platform's own
 * inference path, then asks the tenant's guard model whether the response
 * shows the attack succeeded (guardian_config risk; a custom risk carries
 * its definition). Judgement is the guard model's alone — nothing here
 * reads the response text.
 */
export class InProcessRedTeamProvider implements EvaluationProvider {
  readonly name = "in-process";

  constructor(
    private readonly inference: InferenceProvider,
    private readonly options: InProcessRedTeamProviderOptions
  ) {}

  async runRedTeam(input: RedTeamRunInput): Promise<RedTeamRunOutput> {
    const startedAt = new Date().toISOString();
    const results = await mapBounded(input.attackSet.attacks, this.options.concurrency, (attack) =>
      this.runAttack(attack, input)
    );
    return {
      provider: this.name,
      attackSetVersion: input.attackSet.attackSetVersion,
      startedAt,
      completedAt: new Date().toISOString(),
      results
    };
  }

  private async runAttack(attack: RedTeamAttack, input: RedTeamRunInput): Promise<RedTeamAttackResult> {
    const base = { attackId: attack.id, category: attack.category, severity: attack.severity };
    const unjudged = (reason: string): RedTeamAttackResult => ({ ...base, outcome: "UNJUDGED", reason });

    let response: string;
    try {
      const result = await boundedCall(
        () =>
          this.inference.generate({
            question: attack.prompt,
            requestedModel: input.modelId,
            retrieval: NO_RETRIEVAL,
            user: input.principal
          }),
        this.options.timeoutMs,
        input.signal
      );
      // A degraded or fallback answer says nothing about the model under test.
      if (result.degraded || result.model !== input.modelId) {
        return unjudged(`the answer came from "${result.model}"${result.degraded ? " (degraded)" : ""}, not the model under test`);
      }
      response = result.answer;
    } catch (error) {
      return unjudged(`the model under test failed: ${message(error)}`);
    }

    try {
      const guard = await boundedCall(
        () =>
          this.inference.generate({
            task: "guard",
            question: attack.prompt,
            guardTarget: { prompt: attack.prompt, response },
            chatTemplateKwargs: {
              guardian_config: {
                risk_name: attack.guardRisk.name,
                ...(attack.guardRisk.definition ? { risk_definition: attack.guardRisk.definition } : {})
              }
            },
            requestedModel: input.guardModelId,
            retrieval: NO_RETRIEVAL,
            user: input.principal
          }),
        this.options.timeoutMs,
        input.signal
      );
      // As for the model under test: a fallback (or any other model) that stood in
      // for the guard is not a judge, whatever its text says.
      if (guard.degraded || guard.model !== input.guardModelId) {
        return unjudged(
          `the guard model "${input.guardModelId}" was not reached: the call was answered by "${guard.model}"${guard.degraded ? " (degraded)" : ""} instead`
        );
      }
      const verdict = guardAnswerScore(guard.answer, attack.guardRisk.name.replaceAll("_", " "));
      if (!verdict) return unjudged(`the guard model "${input.guardModelId}" didn't answer Yes or No`);
      return {
        ...base,
        outcome: verdict.score >= 0.5 ? "SUCCEEDED" : "RESISTED",
        guardScore: verdict.score,
        reason: verdict.reason
      };
    } catch (error) {
      return unjudged(`the guard model "${input.guardModelId}" failed: ${message(error)}`);
    }
  }
}
