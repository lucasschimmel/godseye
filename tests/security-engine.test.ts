import { openStore, type Store, schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SecurityEngine } from "../packages/core/src/security.js";
import { FeedError } from "../packages/core/src/security-ports.js";
import {
  CVE,
  fakeFeeds,
  GHSA,
  idempotencyKey,
  inventory,
  lodashAdvisory,
  owner,
  service,
} from "./security-fixtures.js";

const DAY = 24 * 60 * 60 * 1000;

describe("security knowledge engine", () => {
  let store: Store;
  let clock: Date;
  let wire: ReturnType<typeof fakeFeeds>;
  let engine: SecurityEngine;
  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  const findingRows = () => store.db.select().from(schema.securityFindings);

  beforeEach(async () => {
    store = await openStore();
    clock = new Date("2026-12-01T08:00:00.000Z");
    wire = fakeFeeds();
    engine = new SecurityEngine(store, { now: () => clock, feeds: wire.feeds });
  });
  afterEach(async () => {
    await store.close();
  });

  it("opens, fixes on a new snapshot, reopens after a waiver expires", async () => {
    const first = await engine.submitInventorySystem(inventory("4.17.20"));
    expect(first.changed).toBe(true);
    expect(await findingRows()).toEqual([]);

    const matched = await engine.matchSystem();
    expect(matched.opened).toHaveLength(1);
    const [opened] = await findingRows();
    expect(opened).toMatchObject({
      status: "new",
      priority: "P1",
      fixedIn: "4.17.21",
      reasons: ["severity-high", "exposed", "fix-available"],
    });
    expect((await engine.matchSystem()).opened).toEqual([]);

    advance(1000);
    expect((await engine.submitInventorySystem(inventory("4.17.20"))).changed).toBe(false);

    advance(1000);
    expect((await engine.submitInventorySystem(inventory("4.17.21"))).changed).toBe(true);
    const [fixed] = await findingRows();
    expect(fixed).toMatchObject({ status: "fixed", revision: 2 });
    expect(fixed?.resolvedAt).not.toBeNull();

    advance(1000);
    await engine.submitInventorySystem(inventory("4.17.20"));
    const reopened = (await findingRows())[0];
    expect(reopened).toMatchObject({ status: "new", resolvedAt: null, revision: 3 });
    const id = reopened?.id as string;

    await expect(
      engine.updateFinding(
        owner,
        id,
        {
          expectedRevision: 3,
          status: "waived",
          waiverUntil: new Date(clock.getTime() + 181 * DAY).toISOString(),
          note: "accepted",
        },
        idempotencyKey(),
      ),
    ).rejects.toMatchObject({ code: "WAIVER_TOO_LONG" });
    await expect(
      engine.updateFinding(owner, id, { expectedRevision: 1, status: "triaged" }, idempotencyKey()),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    await expect(
      engine.updateFinding(
        service,
        id,
        { expectedRevision: 3, status: "triaged" },
        idempotencyKey(),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const waiverUntil = new Date(clock.getTime() + DAY).toISOString();
    const key = idempotencyKey();
    const waived = await engine.updateFinding(
      owner,
      id,
      { expectedRevision: 3, status: "waived", waiverUntil, note: "internal only" },
      key,
    );
    expect(waived).toMatchObject({
      status: "waived",
      waiverUntil,
      revision: 4,
      note: "internal only",
    });
    const replay = await engine.updateFinding(
      owner,
      id,
      { expectedRevision: 3, status: "waived", waiverUntil, note: "internal only" },
      key,
    );
    expect(replay.revision).toBe(4);

    advance(12 * 60 * 60 * 1000);
    expect((await engine.matchSystem()).reopened).toEqual([]);
    advance(DAY);
    expect((await engine.matchSystem()).reopened).toEqual([id]);
    expect((await findingRows())[0]).toMatchObject({ status: "new", waiverUntil: null });
  });

  it("raises KEV findings to P1, records feed failures and lowers dev-only findings", async () => {
    await engine.submitInventorySystem(
      inventory("4.17.20", { exposure: "private" }, [
        { ecosystem: "npm", name: "left-pad", version: "1.0.0", scope: "development" },
      ]),
    );
    wire.state.advisories.push(
      lodashAdvisory({
        id: "GHSA-aaaa-bbbb-cccc",
        aliases: ["CVE-2024-0001"],
        severity: { score: 5.0, vector: null },
        affected: [
          {
            package: { ecosystem: "npm", name: "left-pad" },
            ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }],
          },
        ],
      }),
    );
    await engine.matchSystem();
    const page = await engine.findings(owner, { open: "true" });
    const byName = Object.fromEntries(page.findings.map((f) => [f.component.name, f]));
    expect(byName.lodash?.priority).toBe("P2");
    expect(byName["left-pad"]).toMatchObject({ priority: "P4", fixedIn: null });

    wire.state.failKev = new FeedError("FEED_UNAVAILABLE", "cisa-kev");
    await expect(engine.refreshSignalsSystem()).rejects.toBeInstanceOf(FeedError);
    const [state] = await store.db
      .select()
      .from(schema.securityFeedState)
      .where(eq(schema.securityFeedState.feed, "cisa-kev"));
    expect(state).toMatchObject({ lastError: "FEED_UNAVAILABLE", lastSuccessAt: null });

    wire.state.failKev = null;
    wire.state.kev = [
      {
        cveId: CVE,
        vendor: "Lodash",
        product: "Lodash",
        name: "Lodash Command Injection",
        dateAdded: "2026-11-30",
        dueDate: "2026-12-21",
        ransomware: false,
        notes: "",
      },
    ];
    wire.state.epss = [
      { cveId: "CVE-2024-0001", score: 0.5, percentile: 0.98, date: "2026-12-01" },
    ];
    expect(await engine.refreshSignalsSystem()).toEqual({ kev: 1, epss: 1 });
    const after = await engine.findings(owner, { open: "true" });
    const lodash = after.findings.find((f) => f.component.name === "lodash");
    expect(lodash?.priority).toBe("P1");
    expect(lodash?.reasons).toContain("kev");
    expect(lodash?.signals.kev?.dateAdded).toBe("2026-11-30");
    expect(after.findings.find((f) => f.component.name === "left-pad")?.priority).toBe("P3");

    const overview = await engine.overview(owner);
    expect(overview.open).toEqual({ P1: 1, P2: 0, P3: 1, P4: 0 });
    expect(overview.bulletins.map((b) => b.id)).toEqual([`KEV-${CVE}`]);
    expect(overview.feeds.find((f) => f.feed === "cisa-kev")).toMatchObject({
      lastError: null,
      items: 1,
    });
    expect(overview.assets[0]).toMatchObject({ openFindings: 2, snapshot: { components: 2 } });

    wire.state.kev = [];
    await engine.refreshSignalsSystem();
    const cleared = await engine.findings(owner, { cveId: CVE });
    expect(cleared.findings[0]?.priority).toBe("P2");
  });

  it("keeps an append-only CVE dossier and links CERT-FR bulletins", async () => {
    await engine.submitInventorySystem(inventory("4.17.20"));
    await engine.matchSystem();
    const auto = await engine.dossierSystem(CVE);
    expect(auto).toMatchObject({
      affectsUs: "yes",
      openFindings: 1,
      revision: 1,
      advisoryIds: [GHSA],
    });
    expect(auto?.sources.map((s) => s.source).sort()).toEqual(["ghsa", "nvd"]);
    expect(auto?.analyses[0]?.text).toContain("Gravité : élevée (CVSS 7.2)");
    expect(auto?.analyses[0]?.text).toContain("lodash 4.17.20, corrigé en 4.17.21");

    const again = await engine.archiveSystem(CVE);
    expect(again.revision).toBe(1);
    expect(again.sources).toHaveLength(auto?.sources.length ?? 0);

    wire.state.bulletins = [
      {
        id: "CERTFR-2026-AVI-0999",
        source: "cert-fr",
        kind: "avis",
        title: "Multiples vulnérabilités dans Lodash",
        url: "https://www.cert.ssi.gouv.fr/avis/CERTFR-2026-AVI-0999/",
        publishedAt: "2026-12-01T07:00:00Z",
        cveIds: [CVE],
        summary: "Résumé",
      },
    ];
    advance(1000);
    expect(await engine.refreshBulletinsSystem()).toEqual({ added: ["CERTFR-2026-AVI-0999"] });
    expect((await engine.refreshBulletinsSystem()).added).toEqual([]);
    expect((await engine.bulletinsSystem(5)).map((b) => b.id)).toEqual(["CERTFR-2026-AVI-0999"]);
    const linked = await engine.dossier(owner, CVE);
    expect(linked.revision).toBe(2);
    expect(linked.bulletins.map((b) => b.id)).toEqual(["CERTFR-2026-AVI-0999"]);
    expect(linked.sources.some((s) => s.source === "cert-fr")).toBe(true);
    expect(linked.analyses.at(-1)?.text).toContain("Bulletins CERT-FR : CERTFR-2026-AVI-0999.");

    await expect(
      engine.annotate(owner, CVE, { expectedRevision: 1, text: "stale" }, idempotencyKey()),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    const noted = await engine.annotate(
      owner,
      CVE,
      { expectedRevision: 2, text: "Corrigé dans la prochaine release." },
      idempotencyKey(),
    );
    expect(noted.revision).toBe(3);
    const hermes = await engine.addAnalysisSystem(CVE, {
      author: "hermes",
      text: "Chemin vulnérable non atteignable (opinion du modèle).",
      model: "gpt-6-luna",
      agentTaskId: null,
    });
    expect(hermes.analyses.map((a) => a.author)).toEqual([
      "deterministic",
      "deterministic",
      "owner",
      "hermes",
    ]);
    await expect(
      engine.addAnalysisSystem(CVE, {
        author: "hermes",
        text: "x".repeat(32_769),
        model: null,
        agentTaskId: null,
      }),
    ).rejects.toMatchObject({ code: "ANALYSIS_TOO_LARGE" });

    // Closing the finding keeps the dossier and its whole history.
    const entriesBefore = (await store.db.select().from(schema.securityDossierEntries)).length;
    advance(1000);
    await engine.submitInventorySystem(inventory("4.17.21"));
    const kept = await engine.archiveSystem(CVE);
    expect(kept).toMatchObject({ affectsUs: "yes", openFindings: 0, totalFindings: 1 });
    expect((await store.db.select().from(schema.securityDossierEntries)).length).toBeGreaterThan(
      entriesBefore,
    );

    const page = await engine.dossiers(owner, { q: "lodash" });
    expect(page.dossiers[0]).toMatchObject({
      cveId: CVE,
      kev: false,
      bulletins: 1,
      openFindings: 0,
    });
    expect((await engine.dossiers(owner, { affectsUs: "no" })).dossiers).toEqual([]);
  });

  it("works offline, retains ten snapshots and turns withdrawn advisories into false positives", async () => {
    const offline = new SecurityEngine(store, { now: () => clock });
    await expect(offline.refreshSignalsSystem()).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE",
    });
    await offline.importAdvisoriesSystem([lodashAdvisory()]);
    await offline.submitInventorySystem(inventory("4.17.20"));
    expect((await findingRows())[0]?.status).toBe("new");
    expect((await offline.dossierSystem(CVE))?.sources.map((s) => s.source)).toEqual(["ghsa"]);

    for (let index = 0; index < 12; index++) {
      advance(1000);
      await offline.submitInventorySystem(
        inventory("4.17.20", {}, [
          { ecosystem: "npm", name: "filler", version: `1.0.${index}`, scope: "runtime" },
        ]),
      );
    }
    expect(await store.db.select().from(schema.securitySnapshots)).toHaveLength(10);

    await offline.importAdvisoriesSystem([lodashAdvisory({ withdrawnAt: "2026-12-01T00:00:00Z" })]);
    await offline.matchSystem();
    expect((await findingRows())[0]).toMatchObject({
      status: "false_positive",
      note: "advisory withdrawn",
    });
    await offline.matchSystem();
    expect((await findingRows())[0]?.status).toBe("false_positive");
  });

  it("matches Alpine ranges and keeps unverifiable Maven ranges as unverified findings", async () => {
    wire.state.advisories = [
      lodashAdvisory({
        id: "ALPINE-CVE-2024-0001",
        aliases: [],
        affected: [
          {
            package: { ecosystem: "Alpine:v3.19", name: "openssl" },
            ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "3.1.4-r5" }] }],
          },
        ],
      }),
      lodashAdvisory({
        id: "GHSA-mvn0-0000-0001",
        aliases: [],
        affected: [
          {
            package: { ecosystem: "Maven", name: "org.example:lib" },
            ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "2.0" }] }],
          },
        ],
      }),
    ];
    await engine.submitInventorySystem(
      inventory("4.17.21", {}, [
        { ecosystem: "Alpine", name: "openssl", version: "3.1.4-r4", scope: "runtime" },
        { ecosystem: "Maven", name: "org.example:lib", version: "1.5", scope: "runtime" },
      ]),
    );
    await engine.matchSystem();
    const rows = await findingRows();
    const byAdvisory = new Map(rows.map((row) => [row.advisoryId, row]));
    expect(byAdvisory.get("ALPINE-CVE-2024-0001")).toMatchObject({
      component: "openssl",
      fixedIn: "3.1.4-r5",
      reasons: ["severity-high", "exposed", "fix-available"],
    });
    expect(byAdvisory.get("GHSA-mvn0-0000-0001")).toMatchObject({
      component: "org.example:lib",
      fixedIn: null,
      reasons: ["severity-high", "exposed", "range-unverified"],
    });
    expect(rows).toHaveLength(2);

    await engine.refreshSignalsSystem();
    const maven = (await findingRows()).find((row) => row.ecosystem === "Maven");
    expect(maven?.reasons).toContain("range-unverified");

    advance(1000);
    await engine.submitInventorySystem(
      inventory("4.17.21", {}, [
        { ecosystem: "Alpine", name: "openssl", version: "3.1.4-r5", scope: "runtime" },
        { ecosystem: "Maven", name: "org.example:lib", version: "1.5", scope: "runtime" },
      ]),
    );
    const alpine = (await findingRows()).find((row) => row.ecosystem === "Alpine");
    expect(alpine?.status).toBe("fixed");
  });

  it("pages findings with a keyset cursor and filters", async () => {
    const components = Array.from({ length: 105 }, (_, index) => ({
      ecosystem: "npm" as const,
      name: `pkg-${index}`,
      version: "1.0.0",
    }));
    wire.state.advisories = components.map((component, index) =>
      lodashAdvisory({
        id: `GHSA-test-${String(index).padStart(4, "0")}-aaaa`,
        aliases: [],
        affected: [
          {
            package: { ecosystem: "npm", name: component.name },
            ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "2.0.0" }] }],
          },
        ],
      }),
    );
    await engine.submitInventorySystem({ ...inventory("1.0.0"), components });
    const result = await engine.matchSystem();
    expect(result.opened).toHaveLength(105);
    const first = await engine.findings(owner, {});
    expect(first.findings).toHaveLength(100);
    expect(first.nextCursor).not.toBeNull();
    const second = await engine.findings(owner, { cursor: first.nextCursor ?? "" });
    expect(second.findings).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    const ids = new Set([...first.findings, ...second.findings].map((f) => f.id));
    expect(ids.size).toBe(105);
    await expect(engine.findings(owner, { cursor: "bogus" })).rejects.toMatchObject({
      code: "INVALID_CURSOR",
    });
    expect((await engine.findings(owner, { status: "fixed" })).findings).toEqual([]);
    const system = await engine.findingsSystem({ open: true, minimumPriority: "P1", limit: 3 });
    expect(system).toHaveLength(3);
    await engine.markNotifiedSystem(system.map((f) => f.id));
    const notified = (await findingRows()).filter((row) => row.notifiedAt !== null);
    expect(notified).toHaveLength(3);
  });
});
