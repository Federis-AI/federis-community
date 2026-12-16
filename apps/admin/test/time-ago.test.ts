import { describe, expect, it } from "vitest";

import { timeAgo } from "../src/lib/time-ago.js";

describe("timeAgo", () => {
  it("writes how long ago", () => {
    const now = Date.parse("2026-10-23T12:00:00Z");
    expect(timeAgo("2026-10-23T11:59:50Z", now)).toBe("just now");
    expect(timeAgo("2026-10-23T11:00:00Z", now)).toBe("1h ago");
    expect(timeAgo("2026-10-20T12:00:00Z", now)).toBe("3d ago");
  });
});
