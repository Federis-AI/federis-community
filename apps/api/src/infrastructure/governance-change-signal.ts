import type { RealtimeTopic } from "@federis/contracts";

// Governance changes made outside a governance request (an answer held for
// review while answering a chat, for instance) tell the app here, which
// signals the tenant's consoles and wakes the notification outbox. Changes
// made by a governance request are signalled by its route
// (routes/realtime.ts addRealtimeSignals). Nothing listens until the app
// sets a listener; setting one returns the function that restores the
// previous one.

export type GovernanceChangeListener = (tenantId: string, topic: RealtimeTopic, userId?: string) => void;

let listener: GovernanceChangeListener | undefined;

export const setGovernanceChangeListener = (next: GovernanceChangeListener | undefined): (() => void) => {
  const previous = listener;
  listener = next;
  return () => {
    listener = previous;
  };
};

/** Tells the app that `tenantId`'s `topic` changed (for `userId` only, when given); never throws. */
export const signalGovernanceChange = (tenantId: string, topic: RealtimeTopic, userId?: string): void => {
  try {
    listener?.(tenantId, topic, userId);
  } catch {
    // A signal is best effort: the change itself is already committed.
  }
};
