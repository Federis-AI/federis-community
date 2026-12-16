const DEFAULT_TTL_MS = 30 * 60 * 1000;

type SessionEntry<T> = {
  context: T;
  expiresAt: number;
};

export class SessionContextStore<T = unknown> {
  private readonly store = new Map<string, SessionEntry<T>>();
  private cleanupTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly ttlMs: number = DEFAULT_TTL_MS) {}

  set(sessionId: string, context: T): void {
    // TTL is reset on each access (sliding window) so that an active session
    // is never purged mid-conversation; only truly idle sessions expire.
    this.store.set(sessionId, { context, expiresAt: Date.now() + this.ttlMs });
  }

  get(sessionId: string): T | undefined {
    const entry = this.store.get(sessionId);
    if (!entry) {
      return undefined;
    }
    if (Date.now() > entry.expiresAt) {
      this.store.delete(sessionId);
      return undefined;
    }
    entry.expiresAt = Date.now() + this.ttlMs;
    return entry.context;
  }

  purge(sessionId: string): void {
    this.store.delete(sessionId);
  }

  startCleanup(intervalMs: number): void {
    if (this.cleanupTimer !== undefined) {
      return;
    }
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, entry] of this.store) {
        if (now > entry.expiresAt) {
          this.store.delete(id);
        }
      }
    }, intervalMs);
    this.cleanupTimer.unref();
  }
}

export const sessionContextStore = new SessionContextStore();

export const purgeOnSessionEnd = (sessionId: string): void => {
  sessionContextStore.purge(sessionId);
};

// Story 057 — unified session purge covering session context store AND
// session-scoped retrieval context held in retrieval-engine.ts.
// Import is deferred via a type-safe factory to keep the module boundary clean.
type SessionPurgeExtension = { purgeSessionRetrievalContext: (id: string) => void };
let retrievalPurgeExtension: SessionPurgeExtension | undefined;

export const registerRetrievalPurgeExtension = (
  extension: SessionPurgeExtension
): void => {
  retrievalPurgeExtension = extension;
};

export const purgeSessionData = (sessionId: string): void => {
  sessionContextStore.purge(sessionId);
  retrievalPurgeExtension?.purgeSessionRetrievalContext(sessionId);
};
