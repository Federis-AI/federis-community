import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/api.js", () => ({ fetchUserQuotaOverride: vi.fn(async () => null), setUserQuotaOverride: vi.fn(), clearUserQuotaOverride: vi.fn(), fetchGpuScheduling: vi.fn() }));

import { DepartmentsTab } from "../src/components/token-usage/DepartmentsTab.js";
import { ModelsTab } from "../src/components/token-usage/ModelsTab.js";
import { UsersTab } from "../src/components/token-usage/UsersTab.js";
import { deptRows, fmt, modelRows, pct, runtimeOf, sortUsers, trendOf, userRows, usersCsv, type UserTokenRow } from "../src/lib/token-usage.js";

// Token Usage Analytics: per user, per department and per model.

const analytics = {
  window: { from: "2026-10-01T00:00:00Z", to: "2026-10-02T00:00:00Z" },
  breakdown: [
    { key: "u1", userId: "u1", label: "u1", displayName: "End User", department: "federis-dept", requests: 19, reportedTokens: 28_000, estimatedTokens: 0, promptTokens: 21_000, completionTokens: 751, previousTokens: 14_000, topModel: "retail-gemma", lastActiveAt: "2026-10-01T12:00:00Z" },
    { key: "u2", label: "Quiet \"One\"", department: "federis-dept", requests: 3, reportedTokens: 500, estimatedTokens: 0, promptTokens: 400, completionTokens: 100, previousTokens: 0 }
  ],
  departments: [
    { department: "Federis Dept", code: "federis-dept", users: 2, requests: 22, reportedTokens: 28_500, estimatedTokens: 0, promptTokens: 21_400, completionTokens: 851, tokenBudgetMonthly: 10_000_000, costRatePerGpuHourINR: 100, costINR: 1234 },
    { department: "Legacy", users: 1, requests: 1, reportedTokens: 10, estimatedTokens: 0, promptTokens: 5, completionTokens: 5 }
  ],
  models: [{ modelId: "m1", displayName: "Gemma", runtimeTarget: "ollama", requests: 12, reportedTokens: 5_000, estimatedTokens: 0, completionTokens: 751, avgLatencyMs: 6796, costINR: 2 }]
} as never;
const byDepartment = { breakdown: [{ key: "Federis Dept", previousTokens: 57_000 }] } as never;

describe("Token figures", () => {
  it("shortens a count and reads a trend against the period before", () => {
    expect(fmt(35_000)).toBe("35K");
    expect(fmt(1_250_000)).toBe("1.3M");
    expect(trendOf(150, 100)).toEqual({ trend: "up", trendPct: 50 });
    expect(trendOf(50, 100)).toEqual({ trend: "down", trendPct: 50 });
    expect(trendOf(5, 0)).toEqual({ trend: "flat", trendPct: 0 });
    expect(pct(5, 0)).toBe(0);
  });

  it("groups the runtimes the way the console names them", () => {
    expect(runtimeOf("ollama")).toBe("ollama");
    expect(runtimeOf("bedrock")).toBe("external_api");
    expect(runtimeOf("anything-else")).toBe("vllm");
  });
});

describe("Rows from the analytics", () => {
  it("makes a user row with its tokens, trend, top model and last activity", () => {
    const [first, second] = userRows(analytics);
    expect(first).toMatchObject({ userId: "u1", displayName: "End User", totalTokens: 28_000, tokensIn: 21_000, tokensOut: 751, trend: "up", trendPct: 100, topModel: "retail-gemma" });
    expect(second).toMatchObject({ userId: "u2", topModel: "—", lastActive: "—", trend: "flat" });
  });

  it("makes a department row with its budget, a cost only when it has a rate, and says when it has no record", () => {
    const [registered, legacy] = deptRows(analytics, byDepartment);
    expect(registered).toMatchObject({ department: "Federis Dept", quotaTokens: 10_000_000, costINR: 1234, trend: "down" });
    expect(legacy!.department).toBe("Legacy (no active department record)");
    expect(legacy!.costINR).toBeUndefined();
  });

  it("makes a model row, placed on a GPU only when GPU Scheduling says so", () => {
    const placed = modelRows(analytics, { nodes: [{ product: "Apple M3", gpuMemoryGiB: 12, residents: [{ modelId: "m1", state: "LOADED", gpuMemoryGiB: 4.3 }] }] } as never)[0]!;
    expect(placed).toMatchObject({ runtime: "ollama", tokensProduced: 751, status: "RUNNING", gpuCount: 1, gpuType: "Apple M3", vramTotalGB: 12, vramUsedGB: 4.3, avgLatencyMs: 6796 });
    const unplaced = modelRows(analytics, { nodes: [] })[0]!;
    expect(unplaced.gpuCount).toBeUndefined();
    expect(unplaced.costPerKTokens).toBeCloseTo((2 / 5000) * 1000);
  });
});

describe("Sorting and export", () => {
  const rows = userRows(analytics);
  it("sorts by tokens or requests, either way", () => {
    expect(sortUsers(rows, "totalTokens", "desc")[0]!.userId).toBe("u1");
    expect(sortUsers(rows, "requests", "asc")[0]!.userId).toBe("u2");
  });

  it("exports a CSV that quotes what it holds", () => {
    const csv = usersCsv(rows);
    expect(csv.split("\n")[0]).toBe('"userId","displayName","department","tokensIn","tokensOut","totalTokens","requests"');
    expect(csv).toContain('"Quiet ""One"""');
  });
});

const user = (index: number): UserTokenRow => ({ userId: `user-${index}`, displayName: `User ${index}`, department: "federis-dept", tokensIn: 1, tokensOut: 1, totalTokens: 100 - index, requests: 1, trend: "flat", trendPct: 0, topModel: "—", lastActive: "—" });

describe("Tabs", () => {
  it("lists the users, 15 to a page, with the pager over the total", () => {
    const html = renderToStaticMarkup(createElement(UsersTab, { users: Array.from({ length: 20 }, (_, index) => user(index)), loading: false, periodLabel: "last 30 days", onQuotaChanged: async () => undefined }));
    expect(html).toContain("User Token Consumption");
    expect(html).toContain("(20 users · last 30 days)");
    expect(html).toContain("User 14");
    expect(html).not.toContain("User 15<");
    expect(html).toContain("1–15 of 20");
  });

  it("says so when no user made a request", () => {
    expect(renderToStaticMarkup(createElement(UsersTab, { users: [], loading: false, periodLabel: "today", onQuotaChanged: async () => undefined }))).toContain("No governed AI requests by any user in this period.");
  });

  it("shows each department against its budget, and says when it has none", () => {
    const [registered, legacy] = deptRows(analytics, byDepartment);
    const html = renderToStaticMarkup(createElement(DepartmentsTab, { departments: [registered!, legacy!], loading: false }));
    expect(html).toContain("of budget");
    expect(html).toContain("no budget set");
    expect(html).toContain("No budget");
  });

  it("shows a model's runtime and status, and a failure to load with a retry", () => {
    const model = modelRows(analytics, { nodes: [] })[0]!;
    const html = renderToStaticMarkup(createElement(ModelsTab, { models: [model], loading: false, error: undefined, periodLabel: "today", onRetry: () => undefined }));
    for (const text of ["Gemma", "Ollama", "RUNNING", "₹"]) expect(html).toContain(text);
    expect(renderToStaticMarkup(createElement(ModelsTab, { models: [], loading: false, error: "boom", periodLabel: "today", onRetry: () => undefined }))).toContain("Could not load per-model usage data: boom");
  });
});

describe("Token Usage Analytics page", () => {
  it("is a thin page over its tabs", () => {
    const page = readFileSync(new URL("../src/pages/TokenUsageAnalyticsPage.tsx", import.meta.url), "utf8");
    expect(page).toContain("<UsersTab");
    expect(page).toContain("<ModelsTab");
    expect(page.split("\n").length).toBeLessThan(160);
  });
});
