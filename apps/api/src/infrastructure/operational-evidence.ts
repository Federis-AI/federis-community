import type { BackupTargetStatus, DisasterRecoveryDrill, OperationalEvidenceSource, ServiceLevelObjective } from "@federis/contracts";

import type { AdminRegistry, AdminRegistryDefaults } from "./admin-registry.js";

// The admin registry seeds backup targets, DR drills and SLOs from the
// platform's built-in example data (AdminRegistryDefaults) until an operator
// supplies their own — and the file-backed registry writes that seed to disk
// on first use, so a file being present doesn't make its contents measured.
// This tags every record with where it came from: a record whose id is one of
// the built-in examples is "baseline"; anything else (the operator's own data,
// drills the platform ran and recorded) is "recorded". Pages show baseline
// records as such instead of presenting them as live evidence.

type Sourced = { id: string; source?: OperationalEvidenceSource };

const tag = <T extends Sourced>(items: T[], baselineIds: ReadonlySet<string>): T[] =>
  items.map((item) => ({ ...item, source: item.source ?? (baselineIds.has(item.id) ? "baseline" : "recorded") }));

const tagResult = <T extends Sourced>(result: T[] | Promise<T[]>, baselineIds: ReadonlySet<string>): T[] | Promise<T[]> =>
  result instanceof Promise ? result.then((items) => tag(items, baselineIds)) : tag(result, baselineIds);

const idsOf = (items: Array<{ id: string }> | undefined) => new Set((items ?? []).map((item) => item.id));

export const withOperationalEvidenceSource = (registry: AdminRegistry, defaults: AdminRegistryDefaults): AdminRegistry => {
  const baseline = {
    listBackupTargets: idsOf(defaults.backupTargets),
    listDrDrills: idsOf(defaults.drDrills),
    listSloStatus: idsOf(defaults.sloStatus)
  };
  return new Proxy(registry, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (property === "listBackupTargets" || property === "listDrDrills" || property === "listSloStatus") {
        const ids = baseline[property];
        return () => tagResult((value as () => Array<BackupTargetStatus | DisasterRecoveryDrill | ServiceLevelObjective> | Promise<Array<BackupTargetStatus | DisasterRecoveryDrill | ServiceLevelObjective>>).call(target), ids);
      }
      return (value as (...args: unknown[]) => unknown).bind(target);
    }
  });
};
