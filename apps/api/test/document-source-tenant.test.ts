import { describe, expect, it } from "vitest";

import { resolveSourceTenantId } from "../src/domain/document-source-tenant.js";

const baseSource = {
  tenantId: null as string | null,
  notes: [] as string[]
};

describe("resolveSourceTenantId", () => {
  it("prefers the real, server-stamped tenantId field over everything else", () => {
    expect(
      resolveSourceTenantId({
        ...baseSource,
        tenantId: "tenant-a",
        notes: ["tenant-id:tenant-b"] // must be ignored — the real field wins
      })
    ).toBe("tenant-a");
  });

  it("falls back to a notes-prefix convention only for sources with no real tenantId", () => {
    expect(
      resolveSourceTenantId({
        ...baseSource,
        tenantId: null,
        notes: ["Some other note.", "tenant-id:tenant-legacy"]
      })
    ).toBe("tenant-legacy");
  });

  it("recognizes all three documented note prefixes", () => {
    expect(resolveSourceTenantId({ ...baseSource, notes: ["tenantId:tenant-camel"] })).toBe(
      "tenant-camel"
    );
    expect(resolveSourceTenantId({ ...baseSource, notes: ["tenant=tenant-eq"] })).toBe(
      "tenant-eq"
    );
  });

  it("falls back to the platform-default literal for a source with neither", () => {
    // Regression guard: this used to be sourceTenantId()'s ONLY behavior —
    // source.tenantId was never even consulted, so every indexed document
    // landed here regardless of its real tenant. That bug is what the
    // ingestion-worker.ts/ingestion-scheduler.ts fix and the tenant-id
    // backfill script both exist to correct.
    expect(resolveSourceTenantId({ ...baseSource, tenantId: null, notes: [] })).toBe(
      "tenant_federis_internal"
    );
  });
});
