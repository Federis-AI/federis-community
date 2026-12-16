// How many of an assessment's calls are in flight at once, matched to what
// the endpoint can actually serve: a GPU server batches many calls, a
// laptop's engine may answer one at a time. Calls beyond what it serves only
// queue, and a queued call that outlives the per-call timeout is abandoned
// half-generated and asked again — wasted compute. So the level:
//  - starts at 1 and steps up one at a time (slow start), never past the
//    configured maximum;
//  - steps up only after a full round of successes whose latency stayed well
//    inside the timeout;
//  - keeps a step only if it raised throughput (answers per second), judged
//    over enough answers that one long answer does not decide it; a step
//    that did not is undone, and that level becomes the ceiling for a while
//    (a long run tries stepping up again: answer lengths vary);
//  - steps down when an answer came back close to the timeout (calls are
//    queueing), before any is lost;
//  - halves on an overload (a timeout, or a status saying "too many"), at
//    most once per timeout window (calls already in flight when it was
//    lowered time out too), and the level before becomes the ceiling.
// At one call in flight an overload is a real failure: the endpoint is too
// slow even alone.

/** Latency above this share of the timeout means calls are queueing. */
const QUEUEING_LATENCY_SHARE = 0.5;
/** Stepping up is tried only while latency stays under this share of the timeout. */
const HEADROOM_LATENCY_SHARE = 1 / 3;
/** A step up is kept only if throughput rose by at least this much. */
const MIN_THROUGHPUT_GAIN = 1.15;
/** Answers a level is judged over, at least (answer lengths vary a lot). */
const MIN_SAMPLE = 4;
/** After this many answers held at a learned ceiling, stepping up is tried again. */
const RETRY_CEILING_AFTER = 40;

export class AdaptiveConcurrency {
  private current = 1;
  private ceiling: number;
  private readonly max: number;
  /** Answers since the ceiling was last lowered by a step that did not pay. */
  private answersSinceCeiling = 0;
  private inFlight = 0;
  private readonly waiting: Array<() => void> = [];
  private successesAtLevel = 0;
  private slowestAtLevelMs = 0;
  private levelStartedAt: number;
  private lastReducedAt = Number.NEGATIVE_INFINITY;
  /** Throughput measured at the level below, to judge the step up. */
  private previous: { level: number; throughput: number } | undefined;

  constructor(
    max: number,
    /** The per-call timeout: what "close to it" and the overload window are measured against. */
    private readonly windowMs: number,
    private readonly now: () => number = Date.now
  ) {
    this.max = Math.max(1, max);
    this.ceiling = this.max;
    this.levelStartedAt = now();
  }

  get limit(): number {
    return this.current;
  }

  /** Waits for a free slot. */
  async acquire(): Promise<void> {
    while (this.inFlight >= this.current) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.inFlight += 1;
  }

  release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.wake();
  }

  /** A call answered, after `latencyMs`. */
  succeeded(latencyMs: number): void {
    if (latencyMs > this.windowMs * QUEUEING_LATENCY_SHARE && this.current > 1) {
      // Queueing: come down before calls start timing out.
      this.ceiling = this.current - 1;
      this.previous = undefined;
      this.setLevel(this.current - 1);
      return;
    }
    this.successesAtLevel += 1;
    this.slowestAtLevelMs = Math.max(this.slowestAtLevelMs, latencyMs);
    if (this.ceiling < this.max && ++this.answersSinceCeiling >= RETRY_CEILING_AFTER) {
      // Long enough at the learned ceiling: it may have been noise.
      this.ceiling = this.max;
      this.answersSinceCeiling = 0;
    }
    if (this.successesAtLevel < Math.max(this.current, MIN_SAMPLE)) return;

    const elapsed = Math.max(1, this.now() - this.levelStartedAt);
    const throughput = this.successesAtLevel / elapsed;
    if (this.previous && this.previous.level === this.current - 1 && throughput < this.previous.throughput * MIN_THROUGHPUT_GAIN) {
      // More at once served no more answers: the endpoint is at capacity.
      this.ceiling = this.previous.level;
      this.answersSinceCeiling = 0;
      this.previous = undefined;
      this.setLevel(this.ceiling);
      return;
    }
    if (this.current < this.ceiling && this.slowestAtLevelMs < this.windowMs * HEADROOM_LATENCY_SHARE) {
      this.previous = { level: this.current, throughput };
      this.setLevel(this.current + 1);
      return;
    }
    // Stay: measure afresh from here.
    this.previous = undefined;
    this.successesAtLevel = 0;
    this.slowestAtLevelMs = 0;
    this.levelStartedAt = this.now();
  }

  /**
   * An overloaded call: true when the run adapts (the call should be tried
   * again at the lower level, not counted as a failure); false at one call
   * in flight, where it is a real failure.
   */
  overloaded(): boolean {
    const now = this.now();
    if (now - this.lastReducedAt < this.windowMs) return true;
    if (this.current === 1) return false;
    this.ceiling = Math.max(1, this.current - 1);
    this.lastReducedAt = now;
    this.previous = undefined;
    this.setLevel(Math.max(1, Math.floor(this.current / 2)));
    return true;
  }

  private setLevel(level: number): void {
    this.current = Math.max(1, level);
    this.successesAtLevel = 0;
    this.slowestAtLevelMs = 0;
    this.levelStartedAt = this.now();
    this.wake();
  }

  /** Every waiter re-checks for a slot (one takes it; the rest wait again). */
  private wake(): void {
    this.waiting.splice(0).forEach((resume) => resume());
  }
}
