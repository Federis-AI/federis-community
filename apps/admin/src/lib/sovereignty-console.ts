import type { AdminOverview, ControlCenterSnapshot } from "@federis/contracts";

// What the Sovereignty & Failover Controls read off the live control center
// and admin overview. Nothing here is substituted when they are unavailable.

export type OperationsFigures = { refusalRatePercent: number; sovereignPercentage: number };

export const operationsFigures = (controlCenter: ControlCenterSnapshot): OperationsFigures => {
  const requestsTotal = Math.max(controlCenter.operations.requestsTotal, 0);
  const refusedTotal = Math.max(controlCenter.operations.refusedTotal + controlCenter.operations.deniedTotal, 0);
  return {
    refusalRatePercent: requestsTotal > 0 ? Number(((refusedTotal / requestsTotal) * 100).toFixed(2)) : 0,
    sovereignPercentage: controlCenter.deployment.privateNetworkOnly ? 100 : 0
  };
};

export type NetworkZone = {
  id: string;
  name: string;
  status: string;
  runtimeStatus: string;
  notes: string[];
  mtls: "STRICT" | "NOT VERIFIED";
};

export const networkSegmentation = (controlCenter: ControlCenterSnapshot, overview: AdminOverview): { status: string; zones: NetworkZone[] } => {
  const meshStrict = controlCenter.integrations.serviceMtlsMode === "strict";
  return {
    status: controlCenter.integrations.serviceTrustReady ? "VERIFIED" : controlCenter.integrations.runtimeStatus.toUpperCase(),
    zones: overview.integrations.map((component) => ({
      id: component.id,
      name: component.name,
      status: component.status,
      runtimeStatus: component.runtimeStatus,
      notes: component.nextSteps?.length ? component.nextSteps : component.evidence.slice(0, 2),
      mtls: meshStrict ? "STRICT" : "NOT VERIFIED"
    }))
  };
};

export type DrillRow = { id: string; target: string; status: string; completedAt: string; rtoTargetMinutes: number; baseline: boolean };

export type DisasterRecovery = {
  baseline: boolean;
  latestBackupBaseline: boolean;
  latestDrillBaseline: boolean;
  strategy: string;
  rpo: string;
  rto: string;
  lastBackup: string;
  lastRestoreDrill: string;
  drills: DrillRow[];
};

export const disasterRecovery = (controlCenter: ControlCenterSnapshot, overview: AdminOverview): DisasterRecovery => {
  const backupTargets = overview.backupTargets ?? [];
  const drDrills = overview.drDrills ?? [];
  const latestBackup = backupTargets
    .filter((target) => target.lastSuccessAt)
    .sort((a, b) => new Date(b.lastSuccessAt || 0).getTime() - new Date(a.lastSuccessAt || 0).getTime())[0];
  const latestDrill = [...drDrills].sort((a, b) => new Date(b.executedAt).getTime() - new Date(a.executedAt).getTime())[0];
  const worstRpo = Math.max(0, ...drDrills.map((drill) => drill.recoveryPointObjectiveMinutes));
  const worstRto = Math.max(0, ...drDrills.map((drill) => drill.recoveryTimeObjectiveMinutes));
  return {
    baseline: [...backupTargets, ...drDrills].some((item) => item.source === "baseline"),
    latestBackupBaseline: latestBackup?.source === "baseline",
    latestDrillBaseline: latestDrill?.source === "baseline",
    strategy: controlCenter.auditVault.mirrored ? "Mirrored append-only audit vault" : "Primary-region append-only audit vault",
    rpo: drDrills.length ? `${worstRpo} min target` : "No DR drill evidence",
    rto: drDrills.length ? `${worstRto} min target` : "No DR drill evidence",
    lastBackup: latestBackup ? `${latestBackup.status} (${latestBackup.target})` : "No successful backup reported",
    lastRestoreDrill: latestDrill ? `${latestDrill.status} (${new Date(latestDrill.executedAt).toLocaleString()})` : "No restore drill reported",
    drills: drDrills.map((drill) => ({
      id: drill.id,
      target: drill.system,
      status: drill.status,
      completedAt: drill.executedAt,
      rtoTargetMinutes: drill.recoveryTimeObjectiveMinutes,
      baseline: drill.source === "baseline"
    }))
  };
};
