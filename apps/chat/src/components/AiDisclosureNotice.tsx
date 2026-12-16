import { Info, X } from "lucide-react";

import type { AiDisclosure } from "@federis/contracts";

// RBI MRMF §59(ii): people are told they are dealing with AI, what it cannot
// do, and how to reach a human. The server sends the disclosure with every
// answer (governance.aiDisclosure); the full notice is shown on first use
// until acknowledged, and every AI answer carries a short label.

const ACKNOWLEDGED_KEY = "federis.aiDisclosure.acknowledged";

/** Whether this browser already acknowledged the disclosure (unavailable storage counts as not). */
export const disclosureAcknowledged = (): boolean => {
  try {
    return globalThis.localStorage?.getItem(ACKNOWLEDGED_KEY) === "true";
  } catch {
    return false;
  }
};

export const acknowledgeDisclosure = (): void => {
  try {
    globalThis.localStorage?.setItem(ACKNOWLEDGED_KEY, "true");
  } catch {
    // Storage blocked: the notice shows again next time, which is the safe side.
  }
};

export const AiDisclosureBanner = ({
  disclosure,
  onAcknowledge
}: {
  disclosure: AiDisclosure;
  onAcknowledge: () => void;
}) => (
  <aside
    className="ai-disclosure-banner"
    role="note"
    aria-label="AI disclosure"
  >
    <Info size={16} aria-hidden="true" />
    <div>
      <strong>You are using {disclosure.systemName}, an AI system.</strong>
      <ul>
        {disclosure.limitations.map((limitation) => (
          <li key={limitation}>{limitation}</li>
        ))}
      </ul>
      {disclosure.humanEscalationAvailable && (
        <p>{disclosure.humanEscalationPrompt}</p>
      )}
      <small>{disclosure.regulatoryBasis}</small>
    </div>
    <button
      type="button"
      onClick={onAcknowledge}
      aria-label="Acknowledge AI disclosure"
    >
      <X size={14} />
    </button>
  </aside>
);

export const AiDisclosureLabel = ({
  disclosure
}: {
  disclosure: AiDisclosure;
}) => (
  <span
    className="ai-disclosure-label"
    title={disclosure.limitations.join(" ")}
  >
    AI-generated · {disclosure.systemName}
  </span>
);
