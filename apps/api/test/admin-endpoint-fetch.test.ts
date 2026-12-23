import { describe, expect, it, vi } from "vitest";

import { fetchAdminEndpoint } from "../src/infrastructure/admin-endpoint-fetch.js";

describe("admin HTTP endpoints", () => {
  it("keeps an on-prem endpoint usable and never follows redirects", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const endpoint = new URL("https://models.example.internal/v1");
    await expect(fetchAdminEndpoint(endpoint, { method: "GET" }, fetcher)).resolves.toMatchObject({ status: 204 });
    expect(fetcher).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: "GET", redirect: "error" }));
  });

  it("rejects link-local addresses before handing a request to the transport", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(fetchAdminEndpoint("http://[fe80::1]/", {}, fetcher)).rejects.toThrow("Link-local");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects a redirect response from the integration transport", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 302 }));
    await expect(fetchAdminEndpoint("https://models.example.internal/v1", {}, fetcher)).rejects.toThrow("Redirects are not allowed");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
