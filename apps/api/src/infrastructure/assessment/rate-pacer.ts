// Paces an assessment's calls within the model's quota: a fixed interval
// between dispatches (requests per minute) and, when a token budget is
// known, a rolling 60 s window of estimated tokens. A model can be within
// its request budget and still exceed its token budget once prompts get
// long, which request pacing alone cannot catch.

const WINDOW_MS = 60_000;

/** Rough token estimate (~4 characters per token) plus the reply's budget; only needs to keep under a TPM cap. */
export const estimateTokenCount = (
  prompt: string,
  completionBudget: number
): number => Math.ceil(prompt.length / 4) + completionBudget;

export class RatePacer {
  private readonly minIntervalMs: number;
  private nextDispatchAt = 0;
  private tokenWindow: Array<{ at: number; tokens: number }> = [];

  /**
   * @param requestsPerMinute 0 or less: no request pacing.
   * @param tokensPerMinute undefined or 0: no token pacing.
   */
  constructor(
    requestsPerMinute: number,
    private readonly tokensPerMinute?: number
  ) {
    this.minIntervalMs =
      requestsPerMinute > 0 ? Math.ceil(WINDOW_MS / requestsPerMinute) : 0;
  }

  async acquire(estimatedTokens = 0): Promise<void> {
    if (this.minIntervalMs > 0) {
      const now = Date.now();
      const dispatchAt = Math.max(now, this.nextDispatchAt);
      this.nextDispatchAt = dispatchAt + this.minIntervalMs;
      if (dispatchAt > now) await sleep(dispatchAt - now);
    }
    if (
      this.tokensPerMinute &&
      this.tokensPerMinute > 0 &&
      estimatedTokens > 0
    ) {
      await this.waitForTokenBudget(estimatedTokens, this.tokensPerMinute);
    }
  }

  private async waitForTokenBudget(
    estimatedTokens: number,
    limit: number
  ): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.tokenWindow = this.tokenWindow.filter(
        (entry) => now - entry.at < WINDOW_MS
      );
      const used = this.tokenWindow.reduce(
        (sum, entry) => sum + entry.tokens,
        0
      );
      // An empty window always admits: one request larger than the whole
      // budget must still go through rather than wait forever.
      if (used + estimatedTokens <= limit || this.tokenWindow.length === 0) {
        this.tokenWindow.push({ at: now, tokens: estimatedTokens });
        return;
      }
      await sleep(Math.max(50, WINDOW_MS - (now - this.tokenWindow[0]!.at)));
    }
  }
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
