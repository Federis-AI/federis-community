import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const getJson = vi.fn();
vi.mock("../src/lib/api.js", () => ({ getApiBaseUrl: () => "", getJson: (...args: unknown[]) => getJson(...args) }));

import { PersonName } from "../src/components/PersonName.js";
import { loadPersonNames, personLabel } from "../src/lib/mrmf-people.js";

// Governance records name people by user id; the console shows their
// directory name (GET /api/v2/mrmf/people) and keeps the id when unknown.

describe("person names in governance records", () => {
  it("shows the directory name once loaded, and the id for an unknown person or a failed lookup", async () => {
    getJson.mockResolvedValueOnce({ people: [{ id: "u-1", displayName: "Priya Sharma" }] });
    await loadPersonNames(["u-1", "u-2"]);
    expect(getJson.mock.calls[0]![0]).toBe("/api/v2/mrmf/people?ids=u-1,u-2");
    expect(personLabel("u-1")).toBe("Priya Sharma");
    expect(personLabel("u-2")).toBe("u-2");
    expect(renderToStaticMarkup(<PersonName id="u-1" />)).toContain("Priya Sharma");
    expect(renderToStaticMarkup(<PersonName id={null} fallback="Not recorded" />)).toBe("Not recorded");

    getJson.mockRejectedValueOnce(new Error("Request failed with status 500"));
    await loadPersonNames(["u-3"]);
    expect(personLabel("u-3")).toBe("u-3");
  });
});

describe("choosing people and developers of record", () => {
  it("searches the directory and shows a picked person by name at once", async () => {
    const { searchPeople } = await import("../src/lib/mrmf-people.js");
    getJson.mockResolvedValueOnce({ people: [{ id: "u-9", displayName: "Rahul Sen", email: "rahul@example.test" }] });
    const found = await searchPeople(" rahul ");
    expect(getJson.mock.calls.at(-1)![0]).toBe("/api/v2/mrmf/people/search?q=rahul");
    expect(found[0]!.displayName).toBe("Rahul Sen");
    expect(personLabel("u-9")).toBe("Rahul Sen");
  });

  it("searches through the Model Factory request route when the picker is used on a request form", async () => {
    const { searchPeople } = await import("../src/lib/mrmf-people.js");
    getJson.mockResolvedValueOnce({ people: [{ id: "u-7", displayName: "Meera Iyer", email: null }] });
    await searchPeople("meera", undefined, "model-requests");
    expect(getJson.mock.calls.at(-1)![0]).toBe("/api/admin/model-build-requests/people/search?q=meera");
  });

  it("records an external developer as vendor:<name> and shows it as a vendor, never looked up as a person", async () => {
    const { vendorId, isVendorId } = await import("../src/lib/mrmf-people.js");
    const calls = getJson.mock.calls.length;
    const id = vendorId("  Acme   Analytics ");
    expect(id).toBe("vendor:Acme Analytics");
    expect(isVendorId(id)).toBe(true);
    expect(personLabel(id)).toBe("Acme Analytics (vendor)");
    expect(renderToStaticMarkup(<PersonName id={id} />)).toContain("Acme Analytics (vendor)");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(getJson.mock.calls.length).toBe(calls);
  });
});
