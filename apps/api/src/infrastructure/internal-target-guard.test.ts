import { describe, expect, it } from "vitest";

import { blockedInternalTarget } from "./internal-target-guard.js";

const none = async () => [] as string[];

describe("blockedInternalTarget", () => {
  it.each([
    "http://169.254.169.254/latest/meta-data/",
    "http://169.254.0.5:8080",
    "http://[fd00:ec2::254]/",
    "http://[fe80::1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://100.100.100.200/"
  ])("blocks %s", async (url) => {
    expect(await blockedInternalTarget(url, none)).toBeDefined();
  });

  it("blocks a hostname that resolves to the metadata address", async () => {
    expect(await blockedInternalTarget("http://sneaky.example.com", async () => ["169.254.169.254"])).toBeDefined();
  });

  it.each(["http://10.0.0.5:11434", "http://192.168.1.20", "http://localhost:11434", "https://api.openai.com/v1", "http://127.0.0.1"])(
    "allows %s",
    async (url) => {
      expect(await blockedInternalTarget(url, async () => ["10.0.0.5"])).toBeUndefined();
    }
  );

  it("allows an unresolvable host (the request itself will fail)", async () => {
    expect(
      await blockedInternalTarget("http://nope.invalid", async () => {
        throw new Error("ENOTFOUND");
      })
    ).toBeUndefined();
  });
});
