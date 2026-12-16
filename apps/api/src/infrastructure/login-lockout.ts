/**
 * In-memory login lockout tracker.
 *
 * After 3 consecutive failed authentication attempts for the same identifier
 * (username), the account is locked for 15 minutes. A successful login clears
 * the failure counter.
 *
 * A cleanup interval (every 30 min, unref'd) removes stale entries so that the
 * Map does not grow unboundedly in long-running processes.
 */

const MAX_FAILURES = 3;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes

type LockoutEntry = {
  failures: number;
  lockedUntil: number | null;
};

export class LoginLockout {
  private readonly store = new Map<string, LockoutEntry>();

  constructor() {
    const interval = setInterval(() => {
      this.cleanup();
    }, CLEANUP_INTERVAL_MS);

    // Do not prevent the Node.js process from exiting naturally.
    if (typeof interval.unref === "function") {
      interval.unref();
    }
  }

  /**
   * Record a failed authentication attempt for the given identifier.
   * Once failures reach MAX_FAILURES the account is locked for LOCKOUT_DURATION_MS.
   */
  recordFailure(identifier: string): void {
    const entry = this.store.get(identifier) ?? {
      failures: 0,
      lockedUntil: null
    };

    entry.failures += 1;

    if (entry.failures >= MAX_FAILURES) {
      entry.lockedUntil = Date.now() + LOCKOUT_DURATION_MS;
    }

    this.store.set(identifier, entry);
  }

  /**
   * Returns true if the identifier is currently locked out.
   */
  isLocked(identifier: string): boolean {
    const entry = this.store.get(identifier);
    if (!entry?.lockedUntil) {
      return false;
    }
    return entry.lockedUntil > Date.now();
  }

  /**
   * Clear failure state after a successful authentication.
   */
  recordSuccess(identifier: string): void {
    this.store.delete(identifier);
  }

  /**
   * Return lockout status details for the given identifier.
   */
  getLockoutInfo(identifier: string): {
    locked: boolean;
    remainingMs: number;
    failures: number;
  } {
    const entry = this.store.get(identifier);

    if (!entry) {
      return { locked: false, remainingMs: 0, failures: 0 };
    }

    const now = Date.now();
    const locked = entry.lockedUntil !== null && entry.lockedUntil > now;
    const remainingMs =
      locked && entry.lockedUntil !== null
        ? Math.max(0, entry.lockedUntil - now)
        : 0;

    return { locked, remainingMs, failures: entry.failures };
  }

  /**
   * Remove entries whose lockout has expired (called by the cleanup interval).
   */
  private cleanup(): void {
    const now = Date.now();
    for (const [identifier, entry] of this.store.entries()) {
      if (entry.lockedUntil !== null && entry.lockedUntil <= now) {
        this.store.delete(identifier);
      }
    }
  }
}

export const loginLockout = new LoginLockout();
