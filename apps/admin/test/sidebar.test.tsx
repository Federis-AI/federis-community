import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { initials, searchNav, suggestPages, type NavGroup } from "../src/lib/sidebar.js";

// The sidebar: what a search finds, and that every page is listed, with its description, behind no "more" button.

const groups: NavGroup[] = [
  { title: "Governance", items: [{ id: "policies", label: "Policies", hint: "Access & safety policies" }, { id: "audit-ledger", label: "Audit Log", hint: "Immutable cryptographic event trail" }] },
  { title: "Access", items: [{ id: "users", label: "Users & Roles", hint: "Provision users, assign roles" }, { id: "policies", label: "Policies", hint: "Access & safety policies" }] }
];

describe("Quick find", () => {
  it("finds a page by its name or its description, in any case, once", () => {
    expect(searchNav(groups, "AUDIT")?.map((item) => item.id)).toEqual(["audit-ledger"]);
    expect(searchNav(groups, "cryptographic")?.map((item) => item.id)).toEqual(["audit-ledger"]);
    expect(searchNav(groups, "polic")?.map((item) => item.id)).toEqual(["policies"]);
  });

  it("returns nothing to show for an empty search, and an empty list for no match", () => {
    expect(searchNav(groups, "   ")).toBeUndefined();
    expect(searchNav(groups, "zzz")).toEqual([]);
  });
});

describe("Initials", () => {
  it("takes one or two letters from a name", () => {
    expect(initials("Platform Admin")).toBe("PA");
    expect(initials("alice")).toBe("A");
    expect(initials("federis-admin")).toBe("FA");
    expect(initials("  ")).toBe("?");
  });
});

describe("Sidebar component", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("has no more-features button, no icons, no counts and no collapse, and each page shows its description", () => {
    const source = read("../src/components/AppSidebar.tsx");
    expect(source).not.toMatch(/More features|moreOpen|navIcon|ChevronDown|aria-expanded|snav__count|Collapsed/);
    expect(source).toContain("{item.hint}");
    expect(source).toContain("href={`/${item.id}`}");
    expect(source).toContain('aria-current={active ? "page" : undefined}');
  });

  it("keeps Quick find with its keyboard shortcuts, the badges and Exit, and shows the role under the signed-in person, with no role card", () => {
    const source = read("../src/components/AppSidebar.tsx");
    for (const part of ["Quick find", 'event.key === "/"', "Escape", "badgeTitle", "Exit", "snav__role-pill"]) expect(source).toContain(part);
    expect(source).not.toMatch(/Active role|signInMode|SSO Logged In/);
  });

  it("shows a user icon, not initials, and opens the profile from the person in the footer rather than the header", () => {
    const source = read("../src/components/AppSidebar.tsx");
    expect(source).toContain("<User size={16}");
    expect(source).toContain("onOpenProfile");
    expect(source).not.toContain("initials(");
    const app = read("../src/App.tsx");
    expect(app).toContain("onOpenProfile={() => setProfileOpen(true)}");
    expect(app).not.toContain("Profile trigger");
  });

  it("collapses from a button at the right of the title, and the header offers Expand only for a collapsed sidebar", () => {
    const sidebar = read("../src/components/AppSidebar.tsx");
    expect(sidebar).toContain('aria-label="Collapse sidebar"');
    expect(sidebar).toContain("PanelLeftClose");
    const app = read("../src/App.tsx");
    expect(app).toContain('aria-label="Expand sidebar"');
    expect(app).toContain("PanelLeftOpen");
    expect(app).not.toContain("Hide navigation");
    expect(read("../src/styles/header.css")).toContain(".app-container:not(.app-container--sidebar-collapsed) .header .mobile-sidebar-toggle-btn { display: none; }");
  });

  it("is used by App, which no longer holds the old nav code", () => {
    const app = read("../src/App.tsx");
    expect(app).toContain("<AppSidebar");
    expect(app).not.toContain("function NavGroups");
  });
});

describe("Header page search", () => {
  const nav: NavGroup[] = [
    { title: "Governance", items: [{ id: "policies", label: "Policies", hint: "Access & safety policies" }, { id: "audit-ledger", label: "Audit Log", hint: "Immutable cryptographic event trail" }] },
    { title: "Compliance", items: [{ id: "audit-integrity", label: "Audit Integrity", hint: "Hash chain & WORM verification" }, { id: "policy-reports", label: "Policy Reports", hint: "Decision analytics & change history" }] }
  ];
  const ids = (query: string) => suggestPages(nav, query).map((suggestion) => suggestion.item.id);

  it("suggests pages by name, description or group, with a name that starts with the word first", () => {
    expect(ids("audit")).toEqual(["audit-ledger", "audit-integrity"]);
    expect(ids("hash")).toEqual(["audit-integrity"]);
    expect(ids("complian")).toEqual(["audit-integrity", "policy-reports"]);
    expect(ids("polic")).toEqual(["policies", "policy-reports"]);
  });

  it("needs every word to match, so more words narrow the list", () => {
    expect(ids("audit log")).toEqual(["audit-ledger"]);
    expect(ids("audit zzz")).toEqual([]);
  });

  it("suggests nothing for an empty search, and each page once with its group", () => {
    expect(ids("   ")).toEqual([]);
    expect(suggestPages(nav, "audit log")[0]).toEqual({ item: nav[0]!.items[1], group: "Governance" });
    expect(suggestPages([nav[0]!, nav[0]!], "polic")).toHaveLength(1);
  });

  it("caps the list", () => {
    const many: NavGroup[] = [{ title: "G", items: Array.from({ length: 20 }, (_, index) => ({ id: `p${index}`, label: `Page ${index}`, hint: "x" })) }];
    expect(suggestPages(many, "page")).toHaveLength(8);
    expect(suggestPages(many, "page", 3)).toHaveLength(3);
  });

  it("is in the header, replacing the old sample-data search", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const app = read("../src/App.tsx");
    expect(app).toContain("<HeaderSearch");
    expect(app).not.toMatch(/contextSearchData|filteredSearch|header-search-container/);
    expect(read("../src/components/HeaderSearch.tsx")).toContain("metaKey || event.ctrlKey");
  });
});
