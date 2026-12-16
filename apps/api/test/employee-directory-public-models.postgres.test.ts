import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import {
  grantModelToDirectoryUsers,
  loadEmployeeDirectoryUsers,
  provisionAuthenticatedEmployee
} from "../src/infrastructure/employee-directory.js";
import type { AuthPrincipal } from "../src/domain/ports.js";

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;

// Live finding: a model deployed with access scope PUBLIC ("auto-granted")
// reached only the operations record's seed accounts — the tenant's real
// federated users live in the employee directory and never got it.
describe.runIf(Boolean(databaseUrl))("PUBLIC models reach employee-directory accounts", () => {
  const principal = (tenantId: string): AuthPrincipal => {
    const suffix = randomUUID();
    return {
      subject: `entra|${suffix}`,
      userId: `user-${suffix}`,
      issuer: "https://login.microsoftonline.com/test/v2.0",
      roles: ["END_USER"],
      tenantId,
      claims: { email: `${suffix}@example.com` }
    } as AuthPrincipal;
  };

  it("grants a PUBLIC model to every active account in the tenant, once, and not to other tenants", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      const tenant = `tenant-${randomUUID()}`;
      const otherTenant = `tenant-${randomUUID()}`;
      const a = await provisionAuthenticatedEmployee(pool, principal(tenant), undefined, true);
      const b = await provisionAuthenticatedEmployee(pool, principal(tenant), undefined, true);
      const outsider = await provisionAuthenticatedEmployee(pool, principal(otherTenant), undefined, true);
      const modelId = `public-model-${randomUUID()}`;

      expect(await grantModelToDirectoryUsers(pool, modelId, tenant)).toBe(2);
      expect(await grantModelToDirectoryUsers(pool, modelId, tenant)).toBe(0);

      const users = await loadEmployeeDirectoryUsers(pool);
      const allowed = (id: string) => users.find((u) => u.id === id)?.allowedModels ?? [];
      expect(allowed(a.id)).toContain(modelId);
      expect(allowed(b.id)).toContain(modelId);
      expect(allowed(outsider.id)).not.toContain(modelId);
    } finally {
      await pool.end();
    }
  });

  it("a first-time sign-in starts with the tenant's PUBLIC models", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      const user = await provisionAuthenticatedEmployee(pool, principal(`tenant-${randomUUID()}`), "default-model", true, [
        "public-vision",
        "default-model"
      ]);
      expect(user.allowedModels).toEqual(["default-model", "public-vision"]);
    } finally {
      await pool.end();
    }
  });
});
