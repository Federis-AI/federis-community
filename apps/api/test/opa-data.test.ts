import { describe, expect, it } from "vitest";

import { opaDataUrl } from "../src/infrastructure/opa-data.js";

describe("OPA data documents", () => {
  it("are written under the configured data path", () => {
    const config = { FEDERIS_OPA_DATA_PATH: "/v1/data/acme/governance/", FEDERIS_OPA_DATA_SYNC_TIMEOUT_MS: 5_000 };
    expect(opaDataUrl(config, "http://opa:8181", "model_catalog").href).toBe("http://opa:8181/v1/data/acme/governance/model_catalog");
  });
});
