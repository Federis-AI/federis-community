import type { SovereignPolicyConfig } from "@federis/contracts";
import { useEffect, useMemo, useState } from "react";

import { updatePolicies } from "../../lib/api.js";
import { getPolicyBoundaryProfile } from "../../lib/policy-boundary-profile.js";
import { GovButton, GovCard, GovNotice, GovSectionHead } from "../governance-ui.js";
import { Tooltip } from "../Tooltip.js";

// The sovereign admission policy: the OPA rules the policy engine evaluates
// on every governed request, and the region and clearance boundary.

type Region = "IN" | "US" | "EU";
type Clearance = "CONFIDENTIAL" | "SECRET" | "TOP_SECRET";
type RuleKey = "tenantIsolation" | "workspaceEntitlement" | "dataDomainIsolation" | "roleBasedModelAccess";

type PolicyForm = Record<RuleKey, boolean> & { defaultRegion: Region; clearanceCeiling: Clearance };

const DEFAULT_FORM: PolicyForm = {
  tenantIsolation: true,
  workspaceEntitlement: true,
  dataDomainIsolation: true,
  roleBasedModelAccess: true,
  defaultRegion: "IN",
  clearanceCeiling: "SECRET"
};

const RULES: ReadonlyArray<{ key: RuleKey; title: string; tooltip: string; description: string }> = [
  {
    key: "tenantIsolation",
    title: "Tenant Isolation Rule Enforcement",
    tooltip: "When ON, strict data separation between tenants is enforced. Cross-tenant data access is blocked at the OPA boundary.",
    description: "Strictly enforce matching tenant IDs between queries and document schemas."
  },
  {
    key: "workspaceEntitlement",
    title: "Workspace Entitlement Enforcement",
    tooltip: "When ON, all inference requests are checked against the allowed sovereign region list. Requests from outside approved regions are denied.",
    description: "Validate that the requesting workspace has privileges to execute queries."
  },
  {
    key: "dataDomainIsolation",
    title: "Data Domain Isolation Enforcement",
    tooltip: "When ON, users cannot access documents or models above their assigned clearance level. Enforced on every RAG query.",
    description: "Ensure queries do not bridge across disjoint data domains unless permitted."
  },
  {
    key: "roleBasedModelAccess",
    title: "Role-Based Model Access Control",
    tooltip: "When ON, model access is gated by user role in addition to clearance level. Allows fine-grained control over which models each role can invoke.",
    description: "Restrict model invocation based on user roles and clearance levels."
  }
];

const formOf = (policy: SovereignPolicyConfig | undefined): PolicyForm =>
  policy
    ? {
        tenantIsolation: policy.tenantIsolation,
        workspaceEntitlement: policy.workspaceEntitlement,
        dataDomainIsolation: policy.dataDomainIsolation,
        roleBasedModelAccess: policy.roleBasedModelAccess,
        defaultRegion: policy.defaultRegion,
        clearanceCeiling: policy.clearanceCeiling
      }
    : DEFAULT_FORM;

export function AdmissionRulesSection({
  policy,
  activeTenant,
  currentActorId,
  showToast,
  onSaved,
  onNavigate
}: {
  policy: SovereignPolicyConfig | undefined;
  activeTenant: string;
  currentActorId: string;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
  onSaved: () => Promise<void>;
  onNavigate?: ((tabId: string) => void) | undefined;
}) {
  const profile = useMemo(() => getPolicyBoundaryProfile(activeTenant), [activeTenant]);
  const [form, setForm] = useState<PolicyForm>(() => formOf(policy));
  const [saving, setSaving] = useState(false);
  const isBank = activeTenant === "BankHQ";

  // A reload of the saved policy replaces what is on screen.
  useEffect(() => setForm(formOf(policy)), [policy]);

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await updatePolicies({
        actorId: currentActorId,
        reason: "Update sovereign policy controls via admin panel",
        ...form
      });
      showToast("Sovereign policies updated successfully!", "success");
      await onSaved();
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to update policies.", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <GovCard>
        <GovSectionHead
          title={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Sovereign Admission Policy Engine
              <Tooltip text="OPA (Open Policy Agent) rules that evaluate every inference request before execution. Rules are evaluated in order — first match wins." />
            </span>
          }
          description="Manage global OPA rule configurations dynamically; toggling status/rules alters RuleBasedPolicyEngine evaluations."
          actions={
            <GovButton title="Create, edit, validate, and manage Rego policies and OPA bundles" onClick={() => onNavigate?.("opa-bundle-sync")}>
              Manage Rego Policies
            </GovButton>
          }
        />
      </GovCard>

      <form onSubmit={(event) => void handleSave(event)}>
        <GovCard style={{ marginTop: 14 }}>
          <GovSectionHead title="OPA Rule Configurations" />
          {RULES.map((rule) => (
            <div key={rule.key} className="gov-setting">
              <div>
                <div className="gov-setting__title">
                  {rule.title}
                  <Tooltip text={rule.tooltip} />
                </div>
                <div className="gov-setting__description">{rule.description}</div>
              </div>
              <label className="switch">
                <input type="checkbox" aria-label={rule.title} checked={form[rule.key]} onChange={(event) => setForm((current) => ({ ...current, [rule.key]: event.target.checked }))} />
                <span className="slider" />
              </label>
            </div>
          ))}
        </GovCard>

        <GovCard style={{ marginTop: 14 }}>
          <GovSectionHead title={profile.constraintsTitle} description={profile.constraintsSubtitle} />
          <div className="gov-form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))" }}>
            <label className="gov-field">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {profile.regionLabel}
                <Tooltip text={profile.regionTooltip} />
              </span>
              <select className="form-select" value={form.defaultRegion} onChange={(event) => setForm((current) => ({ ...current, defaultRegion: event.target.value as Region }))}>
                <option value="IN">{isBank ? "IN (India / RBI Data Boundary)" : "IN (India Sovereign Cloud)"}</option>
                <option value="US">{isBank ? "US (External Boundary - not for RBI customer data)" : "US (United States Boundary)"}</option>
                <option value="EU">{isBank ? "EU (External Boundary - not for RBI customer data)" : "EU (European Data Boundary)"}</option>
              </select>
              {isBank && form.defaultRegion !== "IN" && (
                <GovNotice tone="danger">BankHQ should normally run with IN residency for RBI-regulated customer and payment data.</GovNotice>
              )}
            </label>
            <label className="gov-field">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {profile.clearanceLabel}
                <Tooltip text={profile.clearanceTooltip} />
              </span>
              <select className="form-select" value={form.clearanceCeiling} onChange={(event) => setForm((current) => ({ ...current, clearanceCeiling: event.target.value as Clearance }))}>
                <option value="CONFIDENTIAL">{isBank ? "Confidential (Retail banking operations)" : "Confidential (Level L1)"}</option>
                <option value="SECRET">{isBank ? "Restricted (Fraud, AML and credit risk)" : "Secret (Level L2)"}</option>
                <option value="TOP_SECRET">{isBank ? "Highly Restricted (Board / regulator / high-risk AML)" : "Top Secret (Level L3)"}</option>
              </select>
            </label>
          </div>
          <p className="gov-meta gov-mono" style={{ marginTop: 12 }}>
            Enforced by API policy evaluation before retrieval/inference: tenant isolation, workspace entitlement, data-domain isolation, role/model access, residency, and clearance ceiling.
          </p>
        </GovCard>

        <div className="gov-modal-actions" style={{ marginTop: 14 }}>
          <GovButton
            type="submit"
            tone="info"
            variant="primary"
            disabled={saving}
            title="Compiles and deploys updated OPA rules to the policy engine. Takes effect immediately on the next request evaluation."
          >
            {saving ? "Applying…" : profile.applyLabel}
          </GovButton>
        </div>
      </form>
    </>
  );
}
