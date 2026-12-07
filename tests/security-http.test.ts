import { randomUUID } from "node:crypto";
import {
  CONTROL_API_HEADER,
  CONTROL_API_VERSION,
  type CveDossierView,
  type SecurityAssetView,
  type SecurityFindingView,
  type SecurityOverviewView,
} from "@godseye/contracts";
import { InfrastructureEngine } from "@godseye/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/control-api/src/app.js";
import { loadConfiguration } from "../apps/control-api/src/config.js";
import { type OwnerAuthFixture, ownerAuthFixture } from "./owner-auth-fixture.js";
import { CVE, fakeFeeds, inventory } from "./security-fixtures.js";

describe("security knowledge over the owner API", () => {
  let fixture: OwnerAuthFixture;
  let app: ReturnType<typeof createApp>;
  let headers: Headers;
  beforeEach(async () => {
    fixture = await ownerAuthFixture();
    const infrastructure = new InfrastructureEngine(fixture.store, {
      securityFeeds: fakeFeeds().feeds,
    });
    app = createApp(
      fixture.core,
      loadConfiguration({ GODSEYE_MODE: "local" }),
      fixture.identity,
      infrastructure.foundation,
      undefined,
      infrastructure,
    );
    headers = (await fixture.session()).headers;
    headers.set(CONTROL_API_HEADER, CONTROL_API_VERSION);
    headers.set("content-type", "application/json");
  });
  afterEach(async () => {
    await fixture.close();
  });
  function request(
    path: string,
    method = "GET",
    body?: unknown,
    key: string | null = randomUUID(),
  ) {
    const selected = new Headers(headers);
    if (method !== "GET" && key) selected.set("idempotency-key", key);
    return app.request(new URL(`/api/v1/security${path}`, fixture.origin), {
      method,
      headers: selected,
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  }

  it("accepts an inventory, archives a CVE, triages and annotates", async () => {
    const submitted = await request("/inventory", "POST", inventory("4.17.20"));
    expect(submitted.status).toBe(200);
    const asset = (await submitted.json()) as SecurityAssetView;
    expect(asset).toMatchObject({ key: "image:registry/app", snapshot: { components: 1 } });
    expect((await request("/inventory", "POST", inventory("4.17.20"), null)).status).toBe(400);

    const archived = await request("/dossiers", "POST", { cveId: CVE });
    expect(archived.status).toBe(200);
    const dossier = (await archived.json()) as CveDossierView;
    expect(dossier).toMatchObject({ cveId: CVE, affectsUs: "yes", openFindings: 1 });

    // The archive mirrored the advisory; a new snapshot is matched at once without network.
    await request("/inventory", "POST", inventory("4.17.19"));
    const page = (await (await request("/findings?open=true")).json()) as {
      findings: SecurityFindingView[];
    };
    expect(page.findings).toHaveLength(1);
    const finding = page.findings[0] as SecurityFindingView;
    expect(finding).toMatchObject({ priority: "P1", fixedIn: "4.17.21", cveIds: [CVE] });

    const one = await request(`/findings/${finding.id}`);
    expect(((await one.json()) as SecurityFindingView).id).toBe(finding.id);
    const triaged = await request(`/findings/${finding.id}`, "POST", {
      expectedRevision: finding.revision,
      status: "triaged",
      note: "Examiné",
    });
    expect(((await triaged.json()) as SecurityFindingView).status).toBe("triaged");
    expect(
      (await request(`/findings/${finding.id}`, "POST", { expectedRevision: 1, status: "waived" }))
        .status,
    ).toBe(422);

    const current = (await (await request(`/dossiers/${CVE}`)).json()) as CveDossierView;
    const noted = await request(`/dossiers/${CVE}/notes`, "POST", {
      expectedRevision: current.revision,
      text: "Mise à jour planifiée.",
    });
    expect(noted.status).toBe(200);
    expect(((await noted.json()) as CveDossierView).analyses.at(-1)?.author).toBe("owner");
    expect((await request("/dossiers/not-a-cve")).status).toBe(422);
    const list = (await (await request(`/dossiers?q=${CVE}`)).json()) as {
      dossiers: { cveId: string }[];
    };
    expect(list.dossiers.map((d) => d.cveId)).toEqual([CVE]);

    const overview = (await (await request("")).json()) as SecurityOverviewView;
    expect(overview.open.P1).toBe(1);
    expect(overview.dossiers).toBe(1);
  });

  it("takes inventory bodies above the default limit, up to the route limit", async () => {
    const components = Array.from({ length: 5_000 }, (_, index) => ({
      ecosystem: "npm",
      name: `some-rather-long-package-name-${index}`,
      version: `1.${index}.0`,
      scope: "runtime",
      direct: false,
    }));
    const large = { ...inventory("1.0.0"), components };
    expect(JSON.stringify(large).length).toBeGreaterThan(256 * 1024);
    const accepted = await request("/inventory", "POST", large);
    expect(accepted.status).toBe(200);
    expect(((await accepted.json()) as SecurityAssetView).snapshot?.components).toBe(5_000);

    const huge = JSON.stringify({ ...large, padding: "x".repeat(8 * 1024 * 1024) });
    expect((await request("/inventory", "POST", huge)).status).toBe(413);
    // Other routes keep the default limit.
    const other = await request("/dossiers", "POST", {
      cveId: CVE,
      padding: "x".repeat(300 * 1024),
    });
    expect(other.status).toBe(413);
  });
});
