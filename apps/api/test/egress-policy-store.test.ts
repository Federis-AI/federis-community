import { describe, expect, it } from "vitest";

import { EgressPolicyEngine, type EgressPolicy } from "../src/infrastructure/egress-policy.js";
import { createEgressPolicyStore, restoreEgressPolicy } from "../src/infrastructure/egress-policy-store.js";

// Egress rules and the mode survive an API restart: what an administrator
// changes is stored, and a fresh engine built from the same baseline gets it back.

const memoryRepository = () => {
  const rows = new Map<string, unknown>();
  return {
    rows,
    list: async <T>(namespace: string, tenantId: string) => [...rows].filter(([key]) => key.startsWith(`${namespace}|${tenantId}|`)).map(([key, value]) => ({ id: key.split("|")[2]!, tenantId, value: value as T, createdAt: "", updatedAt: "" })),
    upsert: async <T>(namespace: string, tenantId: string, id: string, value: T) => void rows.set(`${namespace}|${tenantId}|${id}`, value),
    delete: async (namespace: string, tenantId: string, id: string) => rows.delete(`${namespace}|${tenantId}|${id}`)
  };
};
const baseline = (): EgressPolicy => ({
  mode: "denylist",
  defaultAction: "ALLOW",
  rules: [{ id: "boot-1", pattern: "api.openai.com", action: "DENY", reason: "External LLM.", addedBy: "system", createdAt: "2026-10-01T00:00:00.000Z" }]
});
const restart = async (repository: ReturnType<typeof memoryRepository>, tenantId = "t1") => {
  const engine = new EgressPolicyEngine(baseline());
  const store = createEgressPolicyStore(repository, tenantId);
  await restoreEgressPolicy(engine, store);
  return { engine, store };
};

describe("egress policy store", () => {
  it("brings back a rule added before the restart, with its id and who added it", async () => {
    const repository = memoryRepository();
    const first = await restart(repository);
    const rule = first.engine.addRule({ pattern: "files.example.com", action: "DENY", reason: "Exfiltration risk", addedBy: "admin-1" });
    await first.store.saveRule(rule);

    const second = await restart(repository);
    expect(second.engine.getPolicy().rules).toContainEqual(rule);
    expect(second.engine.check("https://files.example.com/x").allowed).toBe(false);
  });

  it("brings back the mode and default action that were set", async () => {
    const repository = memoryRepository();
    const first = await restart(repository);
    await first.store.saveSettings({ mode: "allowlist", defaultAction: "DENY" });
    const second = await restart(repository);
    expect(second.engine.getPolicy()).toMatchObject({ mode: "allowlist", defaultAction: "DENY" });
  });

  it("keeps the configured mode when none was ever saved", async () => {
    const second = await restart(memoryRepository());
    expect(second.engine.getPolicy()).toMatchObject({ mode: "denylist", defaultAction: "ALLOW" });
  });

  it("does not bring back a rule that was removed", async () => {
    const repository = memoryRepository();
    const first = await restart(repository);
    const rule = first.engine.addRule({ pattern: "gone.example.com", action: "DENY", reason: "Temp", addedBy: "a" });
    await first.store.saveRule(rule);
    await first.store.removeRule(rule);
    expect((await restart(repository)).engine.getPolicy().rules.some((candidate) => candidate.pattern === "gone.example.com")).toBe(false);
  });

  it("does not bring back a configured rule that was removed", async () => {
    const repository = memoryRepository();
    const first = await restart(repository);
    const configured = first.engine.getPolicy().rules[0]!;
    await first.store.removeRule(configured);
    const second = await restart(repository);
    expect(second.engine.getPolicy().rules.some((rule) => rule.pattern === "api.openai.com")).toBe(false);
  });

  it("keeps each tenant's installation separate", async () => {
    const repository = memoryRepository();
    const first = await restart(repository, "t1");
    await first.store.saveRule(first.engine.addRule({ pattern: "t1-only.example.com", action: "DENY", reason: "x", addedBy: "a" }));
    expect((await restart(repository, "t2")).engine.getPolicy().rules.some((rule) => rule.pattern === "t1-only.example.com")).toBe(false);
  });
});
