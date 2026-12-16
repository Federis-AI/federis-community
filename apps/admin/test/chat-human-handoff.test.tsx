import { HumanEscalationSchema } from "@federis/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  ESCALATION_REASON_MAX_LENGTH,
  HeldForReviewNotice,
  HumanEscalationStatusChip,
  HumanHandoffDialog,
  escalationStatusText
} from "../../chat/src/components/HumanHandoff.js";

// RBI MRMF §59(iii): a person can ask for a human on any answer; §§60-61:
// an answer held for review is shown as held, not as an answer.

const queued = HumanEscalationSchema.parse({
  escalationId: "handoff_1",
  requestedAt: "2026-10-19T09:00:00.000Z",
  status: "QUEUED",
  slaDueAt: "2026-10-19T13:00:00.000Z"
});

describe("talk to a person in the chat client", () => {
  it("the confirm dialog is an accessible modal with an optional, bounded reason", () => {
    const html = renderToStaticMarkup(
      createElement(HumanHandoffDialog, {
        submitting: false,
        error: null,
        onConfirm: () => undefined,
        onCancel: () => undefined
      })
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("aria-labelledby");
    expect(html).toContain("Talk to a person");
    expect(html).toContain("Reason (optional)");
    expect(html).toContain(`maxLength="${ESCALATION_REASON_MAX_LENGTH}"`);
    expect(ESCALATION_REASON_MAX_LENGTH).toBe(1000);
    expect(html).toContain("Request a person");
  });

  it("shows the request error inline and blocks a second submit while sending", () => {
    const html = renderToStaticMarkup(
      createElement(HumanHandoffDialog, {
        submitting: true,
        error: "Assistant message not found.",
        onConfirm: () => undefined,
        onCancel: () => undefined
      })
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Assistant message not found.");
    expect(html).toContain("Sending…");
    expect(html).toMatch(/type="submit"[^>]*disabled/);
  });

  it("a queued request says a person will follow up and when", () => {
    const html = renderToStaticMarkup(createElement(HumanEscalationStatusChip, { escalation: queued }));
    expect(html).toContain('role="status"');
    expect(html).toContain("A person will follow up — request queued, response due by");
    expect(escalationStatusText(
        HumanEscalationSchema.parse({ escalationId: "handoff_2", requestedAt: queued.requestedAt, status: "QUEUED" })
      )).toBe(
      "A person will follow up — request queued"
    );
  });

  it("a request recorded without a handoff queue, and later states, read plainly", () => {
    expect(escalationStatusText({ ...queued, status: "REQUESTED" })).toBe(
      "Your request for a person has been recorded"
    );
    expect(escalationStatusText({ ...queued, status: "RESOLVED" })).toBe(
      "Your request was resolved by a person"
    );
  });

  it("a held answer is shown as held for human review", () => {
    const html = renderToStaticMarkup(
      createElement(HeldForReviewNotice, {
        message: "This answer needs a reviewer's approval before it can be shared.",
        dueAt: "2026-10-20T09:00:00.000Z"
      })
    );
    expect(html).toContain("Held for human review");
    expect(html).toContain("needs a reviewer");
    expect(html).toContain("Review due by");
  });
});
