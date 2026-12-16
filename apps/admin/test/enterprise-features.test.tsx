import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { EnterpriseFeaturePage } from "../src/components/enterprise/EnterpriseFeaturePage.js";
import { ENTERPRISE_FEATURES, isEnterpriseFeature, withEnterpriseNav, type EnterpriseNavItem } from "../src/lib/enterprise-features.js";

const groups: Array<{ title: string; items: EnterpriseNavItem[] }> = [
  { title: "Workspace", items: [{ id: "dashboard", label: "Dashboard", hint: "" }, { id: "ai-assistant", label: "AI Assistant", hint: "" }] },
  { title: "Governance", items: [{ id: "mrmf-governance", label: "MRMF Governance", hint: "" }, { id: "policies", label: "Policies", hint: "" }] }
];

describe("Enterprise Edition pages in the Community console", () => {
  it("marks every Enterprise page in the navigation, and no Community page", () => {
    const items = withEnterpriseNav(groups, false).flatMap((group) => group.items);
    expect(items.find((item) => item.id === "mrmf-governance")?.badge).toBe("EE");
    expect(items.find((item) => item.id === "policies")?.badge).toBeUndefined();
    expect(items.find((item) => item.id === "dashboard")?.badge).toBeUndefined();
  });

  it("adds Agent Studio right after the AI Assistant only for a role that may open it", () => {
    expect(withEnterpriseNav(groups, false)[0]!.items.map((item) => item.id)).toEqual(["dashboard", "ai-assistant"]);
    const withStudio = withEnterpriseNav(groups, true)[0]!.items;
    expect(withStudio.map((item) => item.id)).toEqual(["dashboard", "ai-assistant", "agent-studio-federis"]);
    expect(withStudio[2]!.badge).toBe("EE");
  });

  it("does not add Agent Studio twice", () => {
    const once = withEnterpriseNav(withEnterpriseNav(groups, true), true)[0]!.items;
    expect(once.filter((item) => item.id === "agent-studio-federis")).toHaveLength(1);
  });

  it("shows a locked page that names the feature and says it is not included", () => {
    const html = renderToStaticMarkup(<EnterpriseFeaturePage tabId="mrmf-governance" onBack={() => undefined} />);
    expect(html).toContain(ENTERPRISE_FEATURES["mrmf-governance"]!.name);
    expect(html).toContain("Enterprise licence");
    expect(html).toContain("not included");
    expect(html).toContain("https://federis.in/");
  });

  it("renders nothing for a Community page", () => {
    expect(isEnterpriseFeature("policies")).toBe(false);
    expect(renderToStaticMarkup(<EnterpriseFeaturePage tabId="policies" onBack={() => undefined} />)).toBe("");
  });
});
