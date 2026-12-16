import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CapabilitiesProvider, useCapabilities } from "../src/lib/capabilities.js";

// Governance screens show an action only when the API lists its route for
// the signed-in person; before the list is known nothing is offered.

function Probe() {
  const { can, loaded } = useCapabilities();
  return <span>{`${loaded}:${can("POST", "/api/v2/mrmf/framework/drafts/:id/verify")}:${can("POST", "/api/v2/mrmf/framework/drafts/:id/approve")}`}</span>;
}

describe("capabilities", () => {
  it("answers from the listed operations", () => {
    const html = renderToStaticMarkup(
      <CapabilitiesProvider operations={["POST /api/v2/mrmf/framework/drafts/:id/verify"]}>
        <Probe />
      </CapabilitiesProvider>
    );
    expect(html).toContain("true:true:false");
  });

  it("offers nothing before the API has answered (fail closed)", () => {
    expect(renderToStaticMarkup(<Probe />)).toContain("false:false:false");
  });
});
