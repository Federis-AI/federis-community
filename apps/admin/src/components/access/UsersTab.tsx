import { Plus, Unlock } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { deletePlatformUser, mutatePlatformUser } from "../../lib/api.js";
import {
  ALL,
  NO_USER_FILTERS,
  USERS_PAGE_SIZE,
  activeFilterCount,
  departmentFilterOptions,
  fetchUserPage,
  type CatalogModel,
  type Department,
  type GovernedUser,
  type ManagedRole,
  type UserFilters,
  type UserPage
} from "../../lib/access.js";
import { ConfirmModal } from "../ConfirmModal.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovPager } from "../GovPager.js";
import { TableSkeleton } from "../LoadingSkeleton.js";
import { ModelAccessModal } from "./ModelAccessModal.js";
import { ProvisionUserModal } from "./ProvisionUserModal.js";
import { UserEditPanel } from "./UserEditPanel.js";

// Governed user accounts, searched, filtered and paged by the server.

const SEARCH_DEBOUNCE_MS = 300;
type Toast = (text: string, type?: "success" | "error" | "info") => void;

export function UsersTab({
  roles,
  departments,
  catalogModels,
  currentActorId,
  showToast
}: {
  roles: ManagedRole[];
  departments: Department[];
  catalogModels: CatalogModel[];
  currentActorId: string;
  showToast: Toast;
}) {
  const [filters, setFilters] = useState<UserFilters>(NO_USER_FILTERS);
  const [searchSent, setSearchSent] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<UserPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<GovernedUser | null>(null);
  const [provisioning, setProvisioning] = useState(false);
  const [modelAccess, setModelAccess] = useState<{ user: GovernedUser | null } | null>(null);
  const [deleting, setDeleting] = useState<GovernedUser | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchSent(filters.search);
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [filters.search]);

  // Only the latest request may fill the table: a slower earlier one must not replace a later one.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const next = await fetchUserPage({ page, limit: USERS_PAGE_SIZE, filters: { ...filters, search: searchSent } });
      if (ticket !== latest.current) return;
      // Deleting the last user of a page leaves it empty: go back to the last page that has users.
      const lastPage = Math.max(1, Math.ceil(next.total / USERS_PAGE_SIZE));
      if (next.users.length === 0 && next.total > 0 && page > lastPage) {
        setPage(lastPage);
        return;
      }
      setError(null);
      setResult(next);
    } catch (err) {
      if (ticket === latest.current) setError(err instanceof Error ? err.message : "Failed to load users.");
    }
  }, [page, filters.role, filters.department, filters.permission, filters.clearance, filters.status, searchSent]);

  useEffect(() => {
    void load();
  }, [load]);

  const filter = (key: keyof UserFilters, value: string) => {
    setFilters((current) => ({ ...current, [key]: value }));
    if (key !== "search") setPage(1);
  };

  const departmentOptions = useMemo(() => departmentFilterOptions(result?.facets.departments ?? [], departments), [result?.facets.departments, departments]);

  const toggleStatus = async (user: GovernedUser) => {
    const action = user.status === "ACTIVE" ? "suspend" : "activate";
    try {
      await mutatePlatformUser(user.id, { action, actorId: currentActorId, reason: "Toggle status via console" });
      showToast(`User status updated to ${action === "suspend" ? "SUSPENDED" : "ACTIVE"}.`, "success");
      setEditing(null);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to update user status.", "error");
    }
  };

  const remove = async (user: GovernedUser) => {
    try {
      await deletePlatformUser(user.id, { actorId: currentActorId, reason: "Delete user via console" });
      showToast(`User ${user.name} deleted.`, "info");
      setDeleting(null);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to delete user.", "error");
    }
  };

  if (editing) {
    return <UserEditPanel user={editing} roles={roles} departments={departments} currentActorId={currentActorId} showToast={showToast} onBack={() => setEditing(null)} onToggleStatus={(user) => void toggleStatus(user)} onSaved={load} />;
  }

  const facets = result?.facets;
  const active = activeFilterCount(filters);
  const select = (label: string, key: Exclude<keyof UserFilters, "search">, allLabel: string, options: Array<{ value: string; label: string }>) => (
    <label className="gov-field">
      {label}
      <select className="form-select" value={filters[key]} onChange={(event) => filter(key, event.target.value)}>
        <option value={ALL}>{allLabel}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
  const plain = (values: string[] | undefined) => (values ?? []).map((value) => ({ value, label: value }));

  return (
    <>
      <GovCard>
        <GovSectionHead
          title="Governed User Accounts"
          description="Search and filter users by role, permissions, department, clearance, and active state."
          actions={
            <span style={{ display: "inline-flex", gap: 8 }}>
              <GovButton icon={<Unlock size={14} aria-hidden="true" />} onClick={() => setModelAccess({ user: null })}>
                Allow Models
              </GovButton>
              <GovButton tone="info" variant="primary" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setProvisioning(true)}>
                Provision User
              </GovButton>
            </span>
          }
        />
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div style={{ display: "flex", gap: 12, alignItems: "flex-end" }}>
          <label className="gov-field" style={{ flex: 1, marginBottom: 0 }}>
            Search users
            <input className="form-input" placeholder="Name, ID, role, department, permission..." value={filters.search} onChange={(event) => filter("search", event.target.value)} />
          </label>
          <GovButton
            disabled={active === 0}
            onClick={() => {
              setFilters(NO_USER_FILTERS);
              setSearchSent("");
              setPage(1);
            }}
          >
            Clear
          </GovButton>
        </div>
        <div className="gov-form-grid" style={{ marginTop: 12, gridTemplateColumns: "repeat(5, minmax(0, 1fr))" }}>
          {select("Role", "role", "All roles", plain(facets?.roles))}
          {select("Department", "department", "All departments", departmentOptions)}
          {select("Permission", "permission", "All permissions", plain(facets?.permissions))}
          {select("Clearance", "clearance", "All clearances", plain(facets?.clearances))}
          {select("Status", "status", "All statuses", plain(facets?.statuses))}
        </div>
        <p className="gov-meta" style={{ marginTop: 4 }}>
          {result ? `Showing ${result.users.length} of ${result.total} users${active > 0 ? ` · ${active} active filter${active === 1 ? "" : "s"}` : ""}` : "Loading users…"}
        </p>

        {result && result.total === 0 ? (
          <GovEmpty>No governed users match the current search and filters.</GovEmpty>
        ) : (
          <div className="gov-audit-table gov-actions-wrap">
            <GovTable minWidth={780}>
              <thead>
                <tr>
                  <th>Display Name</th>
                  <th>Role</th>
                  <th>Department</th>
                  <th>Clearance</th>
                  <th>Permissions</th>
                  <th>Status</th>
                  <th style={{ textAlign: "right" }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {!result ? (
                  <TableSkeleton rows={5} columns={7} label="Loading users" />
                ) : (
                  result.users.map((user) => {
                    const isActive = user.status === "ACTIVE";
                    return (
                      <tr key={user.id} className="gov-request-row">
                        <td>
                          <strong>{user.name}</strong>
                          {user.identityEmail && <div className="gov-meta" style={{ margin: 0 }}>{user.identityEmail}</div>}
                          <div className="gov-meta gov-mono" style={{ margin: 0 }} title={user.id}>{user.id.length > 16 ? `${user.id.slice(0, 8)}…` : user.id}</div>
                          {user.provisioningSource === "JIT_FEDERATED" && <div className="gov-request__good" style={{ fontSize: 11 }}>Microsoft directory</div>}
                        </td>
                        <td>
                          <strong>{user.role}</strong>
                          {user.roleId && <div className="gov-meta gov-mono" style={{ margin: 0 }}>{user.roleId}</div>}
                        </td>
                        <td>{user.department}</td>
                        <td>
                          <GovPill tone="info">{user.clearance}</GovPill>
                        </td>
                        <td style={{ maxWidth: 220, fontSize: 12 }}>
                          {user.permissions?.join(", ") || "None"}
                          <div className="gov-meta" style={{ margin: "4px 0 0" }}>Rate limit: {user.rateLimit ? `${user.rateLimit} RPM` : "unlimited"}</div>
                        </td>
                        <td>
                          <GovPill tone={isActive ? "success" : "danger"}>{user.status}</GovPill>
                        </td>
                        <td>
                          <div className="gov-row-actions">
                            <GovButton onClick={() => setEditing(user)}>Edit</GovButton>
                            <GovButton onClick={() => setModelAccess({ user })}>Models</GovButton>
                            <GovButton onClick={() => void toggleStatus(user)}>{isActive ? "Block" : "Unblock"}</GovButton>
                            <GovButton tone="danger" onClick={() => setDeleting(user)}>
                              Delete
                            </GovButton>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </GovTable>
          </div>
        )}
        {result && result.total > USERS_PAGE_SIZE && <GovPager total={result.total} page={page} pageSize={USERS_PAGE_SIZE} onPageChange={setPage} />}
      </GovCard>

      {provisioning && <ProvisionUserModal roles={roles} departments={departments} currentActorId={currentActorId} showToast={showToast} onClose={() => setProvisioning(false)} onCreated={load} />}
      {modelAccess && <ModelAccessModal initialUser={modelAccess.user} catalogModels={catalogModels} showToast={showToast} onClose={() => setModelAccess(null)} onChanged={load} />}
      {deleting && (
        <ConfirmModal title="Delete user" message={`Delete ${deleting.name} (${deleting.id})? Their access ends straight away and the deletion is recorded in the audit trail.`} confirmLabel="Delete user" busyLabel="Deleting…" onConfirm={() => remove(deleting)} onClose={() => setDeleting(null)} />
      )}
    </>
  );
}
