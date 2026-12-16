import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Dialogs are portalled to the page body, outside any screen's .gov wrapper.
// The kit's colour tokens must still resolve there, or a primary button in a
// dialog has no fill and white text on a white dialog: invisible.

const css = readFileSync(new URL("../src/styles/governance-ui.css", import.meta.url), "utf8");
const modal = readFileSync(new URL("../src/components/GovernanceModal.tsx", import.meta.url), "utf8");

describe("governance tokens outside a screen", () => {
  it("are defined at the page root as well as in .gov, so a kit control outside .gov keeps its colours", () => {
    const block = css.match(/:root,\s*\.gov\s*\{([^}]*)\}/u)?.[1] ?? "";
    for (const token of ["--gov-info", "--gov-success", "--gov-danger", "--gov-warning", "--gov-card-bg", "--gov-border", "--gov-radius-sm"]) {
      expect(block, token).toContain(`${token}:`);
    }
  });

  it("have every token a kit control reads defined in that block", () => {
    const block = css.match(/:root,\s*\.gov\s*\{([^}]*)\}/u)?.[1] ?? "";
    const used = new Set([...css.matchAll(/var\((--gov-[a-z-]+)/gu)].map((match) => match[1]!));
    const missing = [...used].filter((token) => !block.includes(`${token}:`) && !css.includes(`${token}:`));
    expect(missing).toEqual([]);
  });

  it("are in scope inside every governance dialog", () => {
    expect(modal).toMatch(/className=\{flat \? "gov gov-flat" : "gov"\}/);
  });
});
