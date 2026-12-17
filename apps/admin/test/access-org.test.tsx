import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getJson = vi.hoisted(() => vi.fn(async (...args: unknown[]) => ({ success: true, data: [], args })));
const postJson = vi.hoisted(() => vi.fn(async (...args: unknown[]) => ({ success: true, data: {}, args })));
vi.mock("../src/lib/api.js", () => ({ getApiBaseUrl: () => "http://api.test", getJson, postJson }));

import { InvitationList } from "../src/components/access/InvitationsTab.js";
import { OwnerDepartmentSelect, WorkspacesTab } from "../src/components/access/WorkspacesTab.js";
import {
  createInvitation,
  invitationActions,
  linkWorkspaceDataDomain,
  parseLimit,
  revokeInvitation,
  setWorkspaceLimits,
  setWorkspaceOwner,
  unlinkWorkspaceDataDomain,
  type Invitation
} from "../src/lib/access.js";

// Issue 6 in the admin console: department-owned workspaces, workspace
// limits, data-domain links and user invitations.

const departments = [
  { dept_id: "dept_risk", name: "Risk", code: "risk" },
  { dept_id: "dept_ops", name: "Operations", code: "ops" }
];

beforeEach(() => {
  getJson.mockClear();
  postJson.mockClear();
});

describe("workspace client", () => {
  it("sets the owner and the limits on the workspace's own routes", async () => {
    await setWorkspaceOwner("ws 1", "dept_risk");
    await setWorkspaceLimits("ws 1", { token_budget_monthly: 900, rate_limit_rpm: null });
    const [ownerUrl, ownerInit] = getJson.mock.calls[0] as [string, RequestInit];
    expect(ownerUrl).toBe("http://api.test/api/admin/workspaces/ws%201");
    expect(ownerInit.method).toBe("PUT");
    expect(JSON.parse(String(ownerInit.body))).toEqual({ owner_dept_id: "dept_risk" });
    const [limitsUrl, limitsInit] = getJson.mock.calls[1] as [string, RequestInit];
    expect(limitsUrl).toBe("http://api.test/api/admin/workspaces/ws%201/quota");
    expect(JSON.parse(String(limitsInit.body))).toEqual({ token_budget_monthly: 900, rate_limit_rpm: null });
  });

  it("links and unlinks data domains", async () => {
    await linkWorkspaceDataDomain("ws1", "dom1");
    expect(postJson).toHaveBeenCalledWith("http://api.test/api/admin/workspaces/ws1/data-domains", { domain_id: "dom1" });
    await unlinkWorkspaceDataDomain("ws1", "dom1");
    expect(getJson.mock.calls[0]).toEqual(["http://api.test/api/admin/workspaces/ws1/data-domains/dom1", { method: "DELETE" }]);
  });

  it("reads an empty limit as none, and refuses anything but a whole number above zero", () => {
    expect(parseLimit(" ")).toBeNull();
    expect(parseLimit("12")).toBe(12);
    expect(parseLimit("0")).toBeUndefined();
    expect(parseLimit("2.5")).toBeUndefined();
    expect(parseLimit("abc")).toBeUndefined();
  });
});

describe("workspaces tab", () => {
  it("offers every department of the tenant as owner, or none", () => {
    const html = renderToStaticMarkup(createElement(OwnerDepartmentSelect, { value: "dept_ops", departments, onChange: () => undefined }));
    expect(html).toContain("No owning department");
    expect(html).toContain("Risk (risk)");
    expect(html).toMatch(/<option value="dept_ops" selected="">Operations \(ops\)<\/option>/);
  });

  it("explains the quota hierarchy", () => {
    const html = renderToStaticMarkup(createElement(WorkspacesTab, { departments, showToast: () => undefined }));
    expect(html).toContain("department → workspace → user");
  });
});

describe("invitations", () => {
  const invitation = (overrides: Partial<Invitation>): Invitation => ({
    invitation_id: "inv1",
    email: "priya@example.com",
    display_name: "Priya Nair",
    dept_id: "dept_risk",
    workspace_ids: ["ws1"],
    data_domain_ids: [],
    status: "SENT",
    last_error: null,
    sent_at: "2026-12-17T09:00:00Z",
    expires_at: "2026-12-20T09:00:00Z",
    accepted_at: null,
    created_at: "2026-12-17T09:00:00Z",
    ...overrides
  });

  it("sends the invitee, their department and their access to the invitation route", async () => {
    await createInvitation({ email: "a@example.com", display_name: "A", dept_id: "dept_risk", workspace_ids: ["ws1"], data_domain_ids: ["dom1"] });
    expect(postJson).toHaveBeenCalledWith("http://api.test/api/admin/users/invitations", {
      email: "a@example.com",
      display_name: "A",
      dept_id: "dept_risk",
      workspace_ids: ["ws1"],
      data_domain_ids: ["dom1"]
    });
    await revokeInvitation("inv 1");
    expect(getJson.mock.calls[0]).toEqual(["http://api.test/api/admin/users/invitations/inv%201", { method: "DELETE" }]);
  });

  it("offers resend and revoke only where they apply", () => {
    expect(invitationActions("SENT")).toEqual({ resend: true, revoke: true });
    expect(invitationActions("FAILED")).toEqual({ resend: true, revoke: true });
    expect(invitationActions("ACCEPTED")).toEqual({ resend: false, revoke: false });
    expect(invitationActions("REVOKED")).toEqual({ resend: false, revoke: false });
  });

  it("shows each invitation's status, its department by name and why it failed", () => {
    const html = renderToStaticMarkup(
      createElement(InvitationList, {
        invitations: [invitation({}), invitation({ invitation_id: "inv2", status: "FAILED", last_error: "SMTP unavailable" }), invitation({ invitation_id: "inv3", status: "ACCEPTED" })],
        departments,
        onResend: () => undefined,
        onRevoke: () => undefined
      })
    );
    for (const text of ["SENT", "FAILED", "ACCEPTED", "Risk", "SMTP unavailable", "Link expires", "1 workspace, 0 data domains"]) expect(html).toContain(text);
    expect(html.match(/>Resend</g)).toHaveLength(2);
    expect(html.match(/>Revoke</g)).toHaveLength(2);
  });
});
