import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { InspectorModal } from "../src/components/InspectorModal.js";
import { ProfileModal } from "../src/components/ProfileModal.js";

// The profile dialog and the notice dialog: what each shows, and that neither parses text to find its facts.

// A portal does not render on the server: the dialog's frame is stood in for by its title and content.
vi.mock("../src/components/GovernanceModal.js", () => ({
  GovernanceModal: ({ title, subtitle, children }: { title: string; subtitle?: string; children: unknown }) => createElement("div", null, createElement("h2", null, title), subtitle, children as never)
}));

describe("Profile dialog", () => {
  const profile = { userName: "Devops", userId: "583550d2-e3cb-4bea-8c3c-5e076b6d19f5", roleLabel: "DevOps Operator", tenant: "Federis Bank", workspace: undefined, workloadIdentityVerified: false };

  it("shows who is signed in, their role, tenant, workspace and workload identity", () => {
    const html = renderToStaticMarkup(createElement(ProfileModal, { profile, onClose: () => undefined }));
    for (const text of ["Your profile", "Devops", "User ID", "583550d2-e3cb-4bea-8c3c-5e076b6d19f5", "DevOps Operator", "Federis Bank", "Not assigned", "Not verified"]) expect(html).toContain(text);
    expect(html).not.toContain("Security Posture Profile");
  });

  it("says when the workload identity is verified and names a workspace", () => {
    const html = renderToStaticMarkup(createElement(ProfileModal, { profile: { ...profile, workspace: "retail", workloadIdentityVerified: true }, onClose: () => undefined }));
    expect(html).toContain("Verified");
    expect(html).not.toContain("Not verified");
    expect(html).toContain("retail");
  });
});

describe("Notice dialog", () => {
  it("shows the title, the kind, the text and the evidence when there is some", () => {
    const html = renderToStaticMarkup(createElement(InspectorModal, { item: { name: "Role change blocked", type: "authorization", desc: "Current session is locked.", details: "Trace: t1" }, onClose: () => undefined }));
    for (const text of ["Role change blocked", "Authorization", "Current session is locked.", "Evidence", "Trace: t1"]) expect(html).toContain(text);
  });

  it("leaves out the evidence heading when there is none, and says so when nothing is documented", () => {
    const html = renderToStaticMarkup(createElement(InspectorModal, { item: { name: "Alert" }, onClose: () => undefined }));
    expect(html).not.toContain("Evidence");
    expect(html).toContain("No further details are documented.");
  });
});

describe("Notifications popover", () => {
  it("says how long ago for an ISO time and leaves any other text as it is", async () => {
    const { bellTime } = await import("../src/components/NotificationsPopover.js");
    const now = new Date("2026-10-26T12:00:00Z");
    expect(bellTime("2026-10-26T11:59:40Z", now)).toBe("just now");
    expect(bellTime("2026-10-26T11:15:00Z", now)).toBe("45 min ago");
    expect(bellTime("2026-10-26T09:00:00Z", now)).toBe("3 hr ago");
    expect(bellTime("2026-10-22T05:16:54.511Z", now)).toBe("4 days ago");
    expect(bellTime("2 min ago", now)).toBe("2 min ago");
    expect(bellTime("Unavailable", now)).toBe("Unavailable");
  });

  it("lists the newest first, with a non-ISO time such as \"just now\" counted as now", async () => {
    const { newestFirst, NotificationsPopover } = await import("../src/components/NotificationsPopover.js");
    const now = new Date("2026-10-26T12:00:00Z");
    const item = (id: number, time: string) => ({ id, title: `T${id}`, desc: "", time, type: "info" as const });
    const items = [item(1, "2026-10-22T05:16:54Z"), item(2, "just now"), item(3, "2026-10-26T11:00:00Z"), item(4, "just now")];
    expect(newestFirst(items, now).map((entry) => entry.id)).toEqual([2, 4, 3, 1]);
    expect(items.map((entry) => entry.id)).toEqual([1, 2, 3, 4]);
    const html = renderToStaticMarkup(createElement(NotificationsPopover, { items, count: 4, onSelect: () => undefined }));
    expect(html.indexOf("T2")).toBeLessThan(html.indexOf("T1"));
  });

  it("shows each notification's kind, title and detail, and says so when there are none", async () => {
    const { NotificationsPopover } = await import("../src/components/NotificationsPopover.js");
    const items = [{ id: 1, title: "Deployment Ready: walk-faq", desc: "Approved by Admin.", time: "2026-10-22T05:16:54.511Z", type: "info" as const }];
    const html = renderToStaticMarkup(createElement(NotificationsPopover, { items, count: 1, onSelect: () => undefined, onViewAll: () => undefined }));
    for (const text of ["Notifications", "Info", "Deployment Ready: walk-faq", "Approved by Admin.", "Open governance notifications"]) expect(html).toContain(text);
    const empty = renderToStaticMarkup(createElement(NotificationsPopover, { items: [], count: 0, onSelect: () => undefined }));
    expect(empty).toContain("You&#x27;re all caught up");
    expect(empty).not.toContain("Open governance notifications");
  });
});
