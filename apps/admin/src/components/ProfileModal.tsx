import { ShieldCheck, ShieldAlert, User } from "lucide-react";

import { DefinitionList } from "./DefinitionList.js";
import { GovButton, GovPill } from "./governance-ui.js";
import { GovernanceModal } from "./GovernanceModal.js";

// Who is signed in and where they act: the person, their role, the tenant and
// workspace, and whether the platform has verified its own workload identity.

export type ProfileDetails = {
  userName: string;
  userId?: string | undefined;
  roleLabel: string;
  tenant: string;
  workspace?: string | undefined;
  workloadIdentityVerified: boolean;
};

export function ProfileModal({ profile, onClose }: { profile: ProfileDetails; onClose: () => void }) {
  return (
    <GovernanceModal flat title="Your profile" subtitle="The identity and context this session acts in." onClose={onClose}>
      <div style={{ display: "flex", alignItems: "center", gap: 14, margin: "4px 0 16px" }}>
        <span aria-hidden="true" style={{ width: 48, height: 48, borderRadius: "50%", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, background: "var(--gov-strip-bg)", border: "1px solid var(--gov-border)", color: "var(--text-secondary)" }}>
          <User size={22} />
        </span>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 17, fontWeight: 700, color: "var(--text-primary)", overflowWrap: "anywhere" }}>{profile.userName}</div>
          <div style={{ marginTop: 4 }}>
            <GovPill tone="success">{profile.roleLabel}</GovPill>
          </div>
        </div>
      </div>
      <DefinitionList
        label="Profile"
        rows={[
          { label: "User ID", value: profile.userId || "Not available", mono: true, muted: !profile.userId },
          { label: "Tenant", value: profile.tenant },
          { label: "Workspace", value: profile.workspace || "Not assigned", muted: !profile.workspace },
          {
            label: "Workload identity",
            help: "Whether the platform's own services have proven their identity to each other (SPIRE).",
            value: profile.workloadIdentityVerified ? (
              <GovPill tone="success">
                <ShieldCheck size={12} aria-hidden="true" />
                Verified
              </GovPill>
            ) : (
              <GovPill tone="warning">
                <ShieldAlert size={12} aria-hidden="true" />
                Not verified
              </GovPill>
            )
          }
        ]}
      />
      <div className="gov-modal-actions" style={{ marginTop: 16 }}>
        <GovButton onClick={onClose}>Close</GovButton>
      </div>
    </GovernanceModal>
  );
}
