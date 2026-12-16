import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("model lifecycle database contract", () => {
  it("ships an upgrade migration for every API compatibility field", () => {
    const migration = readFileSync(
      new URL("../migrations/0045_model_lifecycle_api_alignment.sql", import.meta.url),
      "utf8"
    );
    for (const field of [
      "model_name",
      "version",
      "environment",
      "artifact_uri",
      "framework",
      "strategy",
      "traffic_percent",
      "reason",
      "reason_details",
      "ab_test_id",
      "control_version_id",
      "treatment_version_id"
    ]) {
      expect(migration).toContain(field);
    }
  });
});
