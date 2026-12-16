import { afterAll, expect, it } from "vitest";

import { InventoryRepository } from "../src/infrastructure/repositories/inventory-repository.js";
import { createMrmfPgContext, describeIfPg, type MrmfPgContext } from "./helpers/mrmf-pg.js";

describeIfPg("MRMF PostgreSQL test fixture", () => {
  let context: MrmfPgContext;
  const getContext = () => (context ??= createMrmfPgContext());

  afterAll(async () => {
    await context?.close();
  });

  it("seeds a catalog + inventory model visible to its tenant only, through RLS", async () => {
    const { appPool, tenantId, seedMrmfModel } = getContext();
    const seeded = await seedMrmfModel({ ownerUserId: "owner-1", developerUserId: "dev-1" });

    const inventory = new InventoryRepository(appPool, "private-cloud");
    const model = await inventory.getModel(tenantId, seeded.modelId);
    expect(model).toEqual(expect.objectContaining({
      id: seeded.modelId,
      modelCatalogId: seeded.modelCatalogId,
      ownerUserId: "owner-1",
      developerUserId: "dev-1",
      lifecycleState: "PROPOSED"
    }));
    expect(await inventory.getModel(`${tenantId}-other`, seeded.modelId)).toBeNull();

    // federis_app without a tenant setting sees nothing (RLS, FORCE).
    const unscoped = await appPool.query("SELECT COUNT(*)::int AS n FROM federis_mrmf_models WHERE id = $1", [seeded.modelId]);
    expect(unscoped.rows[0]).toEqual({ n: 0 });
  });
});
