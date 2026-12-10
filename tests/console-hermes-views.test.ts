import { describe, expect, it } from "vitest";
import { parseHermesSearch } from "../apps/console/src/lib/hermes-search";
import {
  HERMES_NAV_VIEWS,
  HERMES_SUBVIEWS,
  HERMES_VIEWS,
  hermesParentView,
} from "../apps/console/src/lib/hermes-views";

describe("Hermes navigation", () => {
  it("keeps the CVE archive out of the main bar, under Sécurité", () => {
    expect(HERMES_NAV_VIEWS).not.toContain("archive");
    expect(HERMES_NAV_VIEWS).toContain("securite");
    expect(HERMES_SUBVIEWS.securite).toEqual(["securite", "archive"]);
    expect(hermesParentView("archive")).toBe("securite");
    expect(hermesParentView("securite")).toBe("securite");
  });

  it("lists every other view in the main bar, as its own parent", () => {
    const top = Object.keys(HERMES_VIEWS).filter((view) => view !== "archive");
    expect([...HERMES_NAV_VIEWS]).toEqual(top);
    for (const view of HERMES_NAV_VIEWS) expect(hermesParentView(view)).toBe(view);
  });

  it("still accepts archive links with a CVE dossier", () => {
    expect(parseHermesSearch({ vue: "archive", cve: "cve-2026-12345" }, HERMES_VIEWS)).toEqual({
      vue: "archive",
      cve: "CVE-2026-12345",
    });
  });
});
