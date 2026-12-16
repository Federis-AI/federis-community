import type { PostgresDurableRecordRepository } from "./durable-record-repository.js";
import type { EgressPolicy, EgressPolicyEngine, EgressRule } from "./egress-policy.js";

// What an administrator changes about egress (the mode, the default action,
// the rules they add or remove) is stored, so an API restart does not undo it.
// The deployment's own baseline (profile defaults and FEDERIS_EGRESS_CUSTOM_RULES)
// is still built from configuration at startup; the stored changes are applied
// on top of it. A baseline rule has no stable id across restarts, so removing
// one is recorded by its pattern and action.

export const EGRESS_NAMESPACE = "egress-policy";

type Settings = Pick<EgressPolicy, "mode" | "defaultAction">;
type Removal = { pattern: string; action: EgressRule["action"] };
type Repository = Pick<PostgresDurableRecordRepository, "list" | "upsert" | "delete">;

const SETTINGS_ID = "settings";
const ruleId = (rule: Pick<EgressRule, "id">) => `rule:${rule.id}`;
const removalId = (rule: Removal) => `removed:${rule.action}:${rule.pattern.toLowerCase()}`;

export const createEgressPolicyStore = (repository: Repository | undefined, tenantId: string) => ({
  async load(): Promise<{ settings: Settings | undefined; rules: EgressRule[]; removed: Removal[] }> {
    if (!repository) return { settings: undefined, rules: [], removed: [] };
    const records = await repository.list<Settings | EgressRule | Removal>(EGRESS_NAMESPACE, tenantId);
    const byPrefix = <T>(prefix: string) => records.filter((record) => record.id.startsWith(prefix)).map((record) => record.value as T);
    return {
      settings: records.find((record) => record.id === SETTINGS_ID)?.value as Settings | undefined,
      rules: byPrefix<EgressRule>("rule:").sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
      removed: byPrefix<Removal>("removed:")
    };
  },

  async saveSettings(settings: Settings): Promise<void> {
    await repository?.upsert(EGRESS_NAMESPACE, tenantId, SETTINGS_ID, settings);
  },

  async saveRule(rule: EgressRule): Promise<void> {
    await repository?.upsert(EGRESS_NAMESPACE, tenantId, ruleId(rule), rule);
    // A rule added again after being removed is wanted again.
    await repository?.delete(EGRESS_NAMESPACE, tenantId, removalId(rule));
  },

  /** Forgets a stored rule; a rule that was never stored (the baseline's) is recorded as removed. */
  async removeRule(rule: EgressRule): Promise<void> {
    if (!repository) return;
    if (!(await repository.delete(EGRESS_NAMESPACE, tenantId, ruleId(rule)))) {
      await repository.upsert<Removal>(EGRESS_NAMESPACE, tenantId, removalId(rule), { pattern: rule.pattern, action: rule.action });
    }
  }
});

export type EgressPolicyStore = ReturnType<typeof createEgressPolicyStore>;

/** Applies the stored changes to an engine built from the deployment's baseline. */
export const restoreEgressPolicy = async (engine: EgressPolicyEngine, store: EgressPolicyStore): Promise<void> => {
  const { settings, rules, removed } = await store.load();
  const baseline = engine.getPolicy();
  const gone = new Set(removed.map(removalId));
  engine.updatePolicy({
    ...baseline,
    ...(settings ? { mode: settings.mode, defaultAction: settings.defaultAction } : {}),
    rules: [...baseline.rules.filter((rule) => !gone.has(removalId(rule))), ...rules]
  });
};
