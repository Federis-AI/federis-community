import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const getJson = vi.fn();
vi.mock("../src/lib/api.js", () => ({ getApiBaseUrl: () => "", getJson: (...args: unknown[]) => getJson(...args) }));

import { PersonName } from "../src/components/PersonName.js";
import { loadPersonNames, personLabel } from "../src/lib/mrmf-people.js";

// Records name people by user id. The Community Edition has no directory
// lookup by id (that route is Enterprise), so an id shows as it is, without a
// request, until the person is picked through the directory search.

describe("person names in records", () => {
  it("shows an unknown id as it is and asks the API for nothing", async () => {
    await loadPersonNames(["u-1", "u-2"]);
    expect(getJson).not.toHaveBeenCalled();
    expect(personLabel("u-1")).toBe("u-1");
    expect(renderToStaticMarkup(<PersonName id="u-2" />)).toContain("u-2");
    expect(renderToStaticMarkup(<PersonName id={null} fallback="Not recorded" />)).toBe("Not recorded");
  });
});

describe("choosing people and developers of record", () => {
  it("searches the directory and shows a picked person by name at once", async () => {
    const { searchPeople } = await import("../src/lib/mrmf-people.js");
    getJson.mockResolvedValueOnce({ people: [{ id: "u-9", displayName: "Rahul Sen", email: "rahul@example.test" }] });
    const found = await searchPeople(" rahul ");
    expect(getJson.mock.calls.at(-1)![0]).toBe("/api/admin/model-build-requests/people/search?q=rahul");
    expect(found[0]!.displayName).toBe("Rahul Sen");
    expect(personLabel("u-9")).toBe("Rahul Sen");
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
