import { AiDisclosureSchema } from "@federis/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  AiDisclosureBanner,
  AiDisclosureLabel,
  disclosureAcknowledged
} from "../../chat/src/components/AiDisclosureNotice.js";

// RBI MRMF §59(ii): the chat client (embedded in the admin console) shows the
// AI disclosure the server sends with every answer.

const disclosure = AiDisclosureSchema.parse({ isAiGenerated: true });

describe("AI disclosure in the chat client", () => {
  it("the first-use notice states it is AI, its limitations and how to reach a human", () => {
    const html = renderToStaticMarkup(
      createElement(AiDisclosureBanner, {
        disclosure,
        onAcknowledge: () => undefined
      })
    );
    expect(html).toContain("You are using Federis AI, an AI system.");
    for (const limitation of disclosure.limitations)
      expect(html).toContain(limitation);
    expect(html).toContain(disclosure.humanEscalationPrompt);
    expect(html).toContain("§59(ii)");
  });

  it("every AI answer is labelled", () => {
    expect(
      renderToStaticMarkup(createElement(AiDisclosureLabel, { disclosure }))
    ).toContain("AI-generated · Federis AI");
  });

  it("is shown again when the browser cannot remember the acknowledgement", () => {
    expect(disclosureAcknowledged()).toBe(false);
  });
});
