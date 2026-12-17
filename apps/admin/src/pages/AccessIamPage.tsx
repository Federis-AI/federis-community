import { KeyRound } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { DataDomainsTab } from "../components/access/DataDomainsTab.js";
import { InvitationsTab } from "../components/access/InvitationsTab.js";
import { KeysTab } from "../components/access/KeysTab.js";
import { MyApiKeysTab } from "../components/access/MyApiKeysTab.js";
import { RolesTab } from "../components/access/RolesTab.js";
import { UsersTab } from "../components/access/UsersTab.js";
import { WorkspacesTab } from "../components/access/WorkspacesTab.js";
import { GovNotice, GovPageHeader, GovScope, GovTabs } from "../components/governance-ui.js";
import { useToasts } from "../components/useToasts.js";
import { fetchAdminOverview, fetchDepartments } from "../lib/api.js";
import type { AdminOverview } from "@federis/contracts";
import type { Department } from "../lib/access.js";

// App, user and RBAC management: governed users, invitations, managed roles,
// API access keys, workspaces and data domains. The users, workspaces and data domains are
// listed by the server; the roles and keys come with the admin overview.

type Tab = "users" | "invitations" | "roles" | "keys" | "my-keys" | "workspaces" | "data-domains";
const TABS = [
  { id: "users", label: "Governed Users" },
  { id: "invitations", label: "Invitations" },
  { id: "roles", label: "Managed Roles" },
  { id: "keys", label: "API Access Keys" },
  { id: "my-keys", label: "My API keys" },
  { id: "workspaces", label: "Workspaces" },
  { id: "data-domains", label: "Data Domains" }
] as const;

export function AccessIamPage({
  activeTenant,
  actorId,
  onWorkspaceMembershipChanged
}: {
  activeTenant: string;
  actorId?: string | undefined;
  onWorkspaceMembershipChanged?: (() => void) | undefined;
}) {
  // Falls back only when the session has no identity at all (normally a real login's user id).
  const currentActorId = actorId ?? "platform_admin";
  const { showToast, toastHost } = useToasts();
  const [tab, setTab] = useState<Tab>("users");
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [error, setError] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      setError(null);
      setOverview(await fetchAdminOverview());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load roles and keys.");
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  // The tenant's department catalog, for the department fields; without it they fall back to free text.
  useEffect(() => {
    fetchDepartments()
      .then((response) => response.success && Array.isArray(response.data) && setDepartments(response.data))
      .catch(() => undefined);
  }, []);

  const roles = overview?.operations.roles ?? [];

  return (
    <GovScope className="gov-flat">
      <GovPageHeader icon={<KeyRound size={22} />} title="App, User & RBAC Management" subtitle="Govern platform access profiles, configure authorization roles, and issue app API keys." />
      <GovTabs tabs={TABS} active={tab} onChange={setTab} label="Access sections" />
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      {tab === "users" && <UsersTab roles={roles} departments={departments} catalogModels={overview?.modelCatalog.models ?? []} currentActorId={currentActorId} showToast={showToast} />}
      {tab === "roles" && <RolesTab roles={roles} currentActorId={currentActorId} showToast={showToast} onChanged={loadOverview} />}
      {tab === "keys" && <KeysTab keys={overview?.operations.apiKeys ?? []} currentActorId={currentActorId} showToast={showToast} onChanged={loadOverview} />}
      {tab === "my-keys" && <MyApiKeysTab showToast={showToast} />}
      {tab === "invitations" && <InvitationsTab departments={departments} showToast={showToast} />}
      {tab === "workspaces" && <WorkspacesTab departments={departments} showToast={showToast} onMembershipChanged={onWorkspaceMembershipChanged} />}
      {tab === "data-domains" && <DataDomainsTab activeTenant={activeTenant} currentActorId={currentActorId} showToast={showToast} onMembershipChanged={onWorkspaceMembershipChanged} />}
      {toastHost}
    </GovScope>
  );
}

export default AccessIamPage;
