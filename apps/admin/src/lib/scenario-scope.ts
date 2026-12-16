// Which tenant and workspace ids the console's tenant switcher stands for:
// the demo scenarios use their own ids, any other tenant is its own id.

export const scenarioTenantId = (activeTenant: string): string =>
  activeTenant === "DefenseForce"
    ? "tenant_federis_internal"
    : activeTenant === "BankHQ"
      ? "tenant_bankhq_demo"
      : activeTenant === "HomeMinistry"
        ? "tenant_home_ministry_demo"
        : activeTenant;

export const scenarioWorkspaceId = (activeTenant: string, activeWorkspace: string): string =>
  activeTenant === "DefenseForce"
    ? "workspace_mission_ops"
    : activeTenant === "BankHQ"
      ? "workspace_banking_supervision"
      : activeTenant === "HomeMinistry"
        ? "workspace_crisis_response"
        : activeWorkspace;

/** The items that belong to the active tenant or workspace; all of them when none do. */
export const inScenarioScope = <T extends { tenant?: string | undefined; workspace?: string | undefined }>(
  items: readonly T[],
  activeTenant: string,
  activeWorkspace: string
): T[] => {
  const tenantId = scenarioTenantId(activeTenant);
  const workspaceId = scenarioWorkspaceId(activeTenant, activeWorkspace);
  const scoped = items.filter((item) => item.tenant === tenantId || item.workspace === workspaceId || item.workspace === activeWorkspace);
  return scoped.length > 0 ? scoped : [...items];
};
