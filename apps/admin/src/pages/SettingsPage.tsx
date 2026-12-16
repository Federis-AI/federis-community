import { Settings as SettingsIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { DisplaySection } from "../components/settings/DisplaySection.js";
import { EgressPolicySection } from "../components/settings/EgressPolicySection.js";
import { PlatformConfigSection } from "../components/settings/PlatformConfigSection.js";
import { PolicySandboxSection } from "../components/settings/PolicySandboxSection.js";
import { GovCard, GovNotice, GovPageHeader, GovScope, GovSectionHead, GovStatGrid } from "../components/governance-ui.js";
import { useToasts } from "../components/useToasts.js";
import { Tooltip } from "../components/Tooltip.js";
import { fetchSystemConfig, getConfiguredApiBaseUrl, isLiveMode, isMockModeAllowed, recordUiSettingsAudit, setLiveMode, type PlatformConfig } from "../lib/api.js";
import { useCapabilities } from "../lib/capabilities.js";
import { CONFIG_SECTIONS, CONFIG_TEST_CAPABILITY, EGRESS_CAPABILITY } from "../lib/settings.js";

// Platform settings: what the deployment is running with and a check that it
// answers, the egress policy, a Rego sandbox, and this browser's look.

export function SettingsPage({ onRefreshData }: { onRefreshData: () => void }) {
  const { can } = useCapabilities();
  const { showToast, toastHost } = useToasts();
  const [config, setConfig] = useState<PlatformConfig | null>(null);
  const [configError, setConfigError] = useState<string>();
  const [liveMode, setLive] = useState(isLiveMode());
  const mockModeAllowed = isMockModeAllowed();

  const loadConfig = useCallback(async () => {
    setConfigError(undefined);
    try {
      setConfig(await fetchSystemConfig());
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : "The deployment's configuration could not be loaded.");
    }
  }, []);
  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const audit = async (settingGroup: string, settingName: string, values: Record<string, unknown>, reason: string, action = "update") => {
    try {
      await recordUiSettingsAudit({ settingGroup, settingName, action, reason, values, metadata: { source: "admin_global_settings", liveMode } });
    } catch (err) {
      console.warn("Failed to record UI settings audit event.", err);
      showToast("The setting changed, but the audit API did not confirm the audit event.", "error");
    }
  };

  const toggleLive = async (enabled: boolean) => {
    setLive(enabled);
    setLiveMode(enabled);
    await audit("developer_validation_modes", "live_api_engine_routing", { enabled }, "Changed admin console API routing mode.", "toggle");
    onRefreshData();
  };

  return (
    <GovScope className="gov-flat">
      <GovPageHeader icon={<SettingsIcon size={22} />} title="Settings" subtitle="What this deployment is running with, with a check that each part answers; the egress policy; a Rego sandbox; and this browser's look." />
      <GovStatGrid
        minWidth={260}
        items={[
          { label: "Active workspace endpoint", value: getConfiguredApiBaseUrl() || window.location.origin, isText: true },
          { label: "Integration mode", value: liveMode ? "Live API control plane" : "Validation data profile", isText: true, tone: liveMode ? "success" : "warning" }
        ]}
      />

      <div style={{ display: "flex", flexDirection: "column", gap: 14, marginTop: 14 }}>
        {mockModeAllowed && (
          <GovCard as="section" aria-label="Developer and validation modes" style={{ margin: 0 }}>
            <GovSectionHead title="Developer & Validation Modes" description="Control API routing for testing. Off in production: it bypasses real infrastructure." />
            <div className="settings-row">
              <div>
                <strong>Live API engine routing <Tooltip text="Routes the console to the authenticated Federis API instead of validation profiles." /></strong>
                <p style={{ fontSize: 13, color: "var(--text-secondary)" }}>Route all dashboard metrics, audit logs and catalog configuration to the backend endpoint.</p>
              </div>
              <label className="switch">
                <input type="checkbox" aria-label="Live API engine routing" checked={liveMode} onChange={(event) => void toggleLive(event.target.checked)} />
                <span className="slider" />
              </label>
            </div>
          </GovCard>
        )}

        <GovNotice tone="info">
          These values are what the running API was deployed with. They are changed in the deployment's configuration and rolled out, not edited here. A test checks, from the API, that what is configured answers.
        </GovNotice>
        {configError && <GovNotice tone="danger">Could not load the deployment's configuration: {configError}</GovNotice>}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 520px), 1fr))", gap: 14, alignItems: "stretch" }}>
          {CONFIG_SECTIONS.map((section) => (
            <PlatformConfigSection key={section.id} section={section} config={config} canTest={can("POST", CONFIG_TEST_CAPABILITY)} />
          ))}
        </div>

        <EgressPolicySection canManage={can("PUT", EGRESS_CAPABILITY)} showToast={showToast} />
        <DisplaySection onChanged={(setting, values) => void audit("display_settings", setting, values, "Changed admin console display preference.")} />
        {can("POST", "/api/admin/policy-sandbox/evaluate") && <PolicySandboxSection />}
      </div>
      {toastHost}
    </GovScope>
  );
}

export default SettingsPage;
