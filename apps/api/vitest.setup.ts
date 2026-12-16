import { beforeAll, afterAll, vi } from "vitest";

// Ensure isolated Vitest unit test runs use deterministic test overrides
process.env.FEDERIS_CONTROL_PLANE_STORE_MODE = process.env.FEDERIS_CONTROL_PLANE_STORE_MODE ?? "file";
process.env.FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE = process.env.FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE ?? "true";
process.env.FEDERIS_ALLOW_LOCAL_AUTH_BYPASS = process.env.FEDERIS_ALLOW_LOCAL_AUTH_BYPASS ?? "true";

beforeAll(() => {
  vi.useFakeTimers({ now: new Date("2026-07-02T10:00:00Z"), shouldAdvanceTime: true });
});

afterAll(() => {
  vi.useRealTimers();
});
