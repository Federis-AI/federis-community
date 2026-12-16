import { useEffect, useRef, useState, useCallback } from "react";

export interface UseIdleTimeoutOptions {
  idleMinutes?: number;
  onTimeout: () => void;
}

export interface UseIdleTimeoutResult {
  /** Seconds remaining until automatic logout (rounded down). */
  timeRemaining: number;
  /** Call to manually reset the idle timer (e.g. on a user action not covered by native events). */
  resetTimer: () => void;
}

const ACTIVITY_EVENTS: ReadonlyArray<keyof WindowEventMap> = [
  "mousemove",
  "keydown",
  "click",
  "scroll",
];

/**
 * Tracks window activity and calls `onTimeout` when the user has been idle
 * for `idleMinutes` minutes (default 30).
 *
 * Returns `{ timeRemaining, resetTimer }` so callers can show a warning
 * banner when the session is about to expire.
 */
export function useIdleTimeout({
  idleMinutes = 60,
  onTimeout,
}: UseIdleTimeoutOptions): UseIdleTimeoutResult {
  const idleMs = idleMinutes * 60_000;

  // Use a ref for lastActivity so event handlers never capture a stale value.
  const lastActivityRef = useRef<number>(Date.now());

  // Track how many seconds remain until logout for the warning banner.
  const [timeRemaining, setTimeRemaining] = useState<number>(idleMinutes * 60);

  // Stable ref for onTimeout so the interval closure doesn't go stale.
  const onTimeoutRef = useRef<() => void>(onTimeout);
  useEffect(() => {
    onTimeoutRef.current = onTimeout;
  }, [onTimeout]);

  const resetTimer = useCallback(() => {
    lastActivityRef.current = Date.now();
  }, []);

  useEffect(() => {
    // Reset last activity when the hook first mounts.
    lastActivityRef.current = Date.now();

    const handleActivity = () => {
      lastActivityRef.current = Date.now();
    };

    // Attach activity listeners.
    for (const event of ACTIVITY_EVENTS) {
      window.addEventListener(event, handleActivity, { passive: true });
    }

    // Poll every second: update timeRemaining and fire onTimeout when needed.
    const intervalId = window.setInterval(() => {
      const elapsed = Date.now() - lastActivityRef.current;
      const remaining = Math.max(0, Math.floor((idleMs - elapsed) / 1_000));
      setTimeRemaining(remaining);

      if (elapsed >= idleMs) {
        onTimeoutRef.current();
      }
    }, 1_000);

    return () => {
      for (const event of ACTIVITY_EVENTS) {
        window.removeEventListener(event, handleActivity);
      }
      window.clearInterval(intervalId);
    };
  }, [idleMs]);

  return { timeRemaining, resetTimer };
}
