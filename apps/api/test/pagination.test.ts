import { describe, expect, it } from "vitest";

import { paginate, parseLimit, parsePage } from "../src/domain/pagination.js";

// Server-side paging for the admin lists: how a page and a limit are read, and
// which slice of a list they select.

describe("parsePage", () => {
  it("reads a positive whole number", () => {
    expect(parsePage("3")).toBe(3);
  });

  it("serves page 1 for anything else", () => {
    for (const value of [undefined, "", "0", "-2", "abc", "1.5x", "NaN"]) expect(parsePage(value)).toBe(1);
  });
});

describe("parseLimit", () => {
  it("reads a positive whole number up to the maximum", () => {
    expect(parseLimit("15", 100, 500)).toBe(15);
    expect(parseLimit("900", 100, 500)).toBe(500);
  });

  it("serves the default for anything else", () => {
    for (const value of [undefined, "", "0", "-5", "abc"]) expect(parseLimit(value, 50, 200)).toBe(50);
  });
});

describe("paginate", () => {
  const items = Array.from({ length: 20 }, (_, index) => index + 1);

  it("returns the slice for the page, with the total", () => {
    expect(paginate(items, 2, 8)).toEqual({ items: [9, 10, 11, 12, 13, 14, 15, 16], total: 20, page: 2, limit: 8 });
  });

  it("returns what is left on the last page", () => {
    expect(paginate(items, 3, 8).items).toEqual([17, 18, 19, 20]);
  });

  it("returns an empty page past the end, still stating the total", () => {
    expect(paginate(items, 9, 8)).toEqual({ items: [], total: 20, page: 9, limit: 8 });
  });
});
