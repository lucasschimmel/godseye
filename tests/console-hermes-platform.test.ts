import { FINDING_REASONS, type SecurityFindingView } from "@godseye/contracts";
import { describe, expect, it } from "vitest";
import { dossierTimeline, safeExternalUrl } from "../apps/console/src/lib/hermes-archive";
import {
  FINDING_REASON_LABELS,
  feedErrorLabel,
  PRIORITY_LABELS,
  reasonLabel,
} from "../apps/console/src/lib/hermes-labels";
import { budgetUse, formatMicros, parseDollars } from "../apps/console/src/lib/hermes-money";
import { cronLabel, relativeTime, schedulePreset } from "../apps/console/src/lib/hermes-schedule";
import { parseHermesSearch } from "../apps/console/src/lib/hermes-search";
import {
  askHermesMessage,
  DEFAULT_FILTERS,
  findingAge,
  findingQuery,
  isActionable,
  matchesClientFilters,
  normalizeCveId,
  waiverBounds,
  waiverInstant,
} from "../apps/console/src/lib/hermes-security";
import {
  applyTemplate,
  checkBudget,
  createWatchBody,
  emptyDraft,
  parseSources,
} from "../apps/console/src/lib/hermes-watch-form";

const NOW = Date.parse("2026-12-06T10:00:00.000Z");
const PROFILE = "22222222-2222-4222-8222-222222222222";

describe("cron labels", () => {
  it.each([
    ["0 * * * *", "Toutes les heures"],
    ["15 * * * *", "Toutes les heures à :15"],
    ["*/10 * * * *", "Toutes les 10 minutes"],
    ["0 */6 * * *", "Toutes les 6 heures"],
    ["0 7 * * *", "Tous les jours à 07:00 UTC"],
    ["30 7 * * 1", "Chaque lundi à 07:30 UTC"],
    ["0 7 * * 1-5", "Du lundi au vendredi à 07:00 UTC"],
    ["0 7 1 * *", "Le 1er de chaque mois à 07:00 UTC"],
    ["0 7 15 * *", "Le 15 de chaque mois à 07:00 UTC"],
  ])("renders %s in French", (cron, label) => {
    expect(cronLabel(cron)).toBe(label);
  });
  it("falls back to the raw expression and handles manual watches", () => {
    expect(cronLabel("0 7 * 3 *")).toContain("0 7 * 3 *");
    expect(cronLabel(null)).toBe("Manuelle ou sur événement");
  });
  it("recognises presets", () => {
    expect(schedulePreset("0  *  * * *")).toBe("hourly");
    expect(schedulePreset("1 2 3 4 5")).toBe("custom");
  });
  it("formats relative times", () => {
    expect(relativeTime("2026-12-06T13:00:00.000Z", NOW)).toBe("dans 3 h");
    expect(relativeTime("2026-12-03T10:00:00.000Z", NOW)).toBe("il y a 3 j");
  });
});

describe("money", () => {
  it("parses French and English decimals within bounds", () => {
    expect(parseDollars("1,5", 2_000_000)).toBe(1_500_000);
    expect(parseDollars("0.25", 2_000_000)).toBe(250_000);
    expect(parseDollars("3", 2_000_000)).toBeNull();
    expect(parseDollars("-1", 2_000_000)).toBeNull();
    expect(parseDollars("abc", 2_000_000)).toBeNull();
  });
  it("formats micros and budget burn", () => {
    expect(formatMicros(1_500_000).replace(/\s/g, " ")).toContain("1,50");
    expect(budgetUse(4_000_000, 5_000_000)).toEqual({ ratio: 0.8, tone: "warn" });
    expect(budgetUse(6_000_000, 5_000_000).tone).toBe("danger");
    expect(budgetUse(0, 0)).toEqual({ ratio: 0, tone: "muted" });
  });
});

describe("priority and reason labels", () => {
  it("explains every reason code", () => {
    expect(reasonLabel("kev")).toContain("CISA KEV");
    expect(reasonLabel("unknown-code")).toBe("Motif non documenté");
    expect(Object.keys(FINDING_REASON_LABELS).sort()).toEqual([...FINDING_REASONS].sort());
    expect(PRIORITY_LABELS.P1).toMatch(/^P1/);
    expect(feedErrorLabel("FEED_UNAVAILABLE")).toBe("Source injoignable");
    expect(feedErrorLabel("WHATEVER")).toBe("Erreur de synchronisation");
  });
});

const finding = (patch: Partial<SecurityFindingView> = {}): SecurityFindingView => ({
  id: "11111111-1111-4111-8111-111111111111",
  asset: {
    id: "33333333-3333-4333-8333-333333333333",
    key: "image:console",
    label: "Console",
    kind: "image",
    projectId: null,
    exposure: "public",
  },
  component: { ecosystem: "npm", name: "lodash", version: "4.17.20", scope: "runtime" },
  advisoryId: "GHSA-aaaa-bbbb-cccc",
  cveIds: ["CVE-2021-23337"],
  summary: "Command injection",
  severity: { level: "high", score: 7.2, vector: null },
  signals: { kev: null, epss: null },
  priority: "P2",
  reasons: ["severity-high", "fix-available"],
  fixedIn: "4.17.21",
  status: "new",
  waiverUntil: null,
  note: null,
  firstSeenAt: "2026-12-01T10:00:00.000Z",
  lastSeenAt: "2026-12-06T10:00:00.000Z",
  resolvedAt: null,
  revision: 1,
  ...patch,
});

describe("security helpers", () => {
  it("bounds waivers to 180 days", () => {
    expect(waiverBounds(NOW)).toEqual({ min: "2026-12-07", max: "2027-06-04" });
    expect(waiverInstant("2026-12-07", NOW)).toBe("2026-12-07T00:00:00.000Z");
    expect(waiverInstant("2027-06-04", NOW)).not.toBeNull();
    expect(waiverInstant("2027-06-05", NOW)).toBeNull();
    expect(waiverInstant("2026-12-06", NOW)).toBeNull();
    expect(waiverInstant("not-a-date", NOW)).toBeNull();
  });
  it("builds finding queries and client filters", () => {
    expect(findingQuery(DEFAULT_FILTERS)).toBe("?open=true");
    expect(
      findingQuery({ ...DEFAULT_FILTERS, status: "waived", priority: "P1", projectId: "x" }, "c1"),
    ).toBe("?priority=P1&status=waived&cursor=c1");
    expect(isActionable(finding())).toBe(true);
    expect(isActionable(finding({ fixedIn: null }))).toBe(false);
    expect(matchesClientFilters(finding(), { ...DEFAULT_FILTERS, kevOnly: true })).toBe(false);
  });
  it("normalises CVE ids and ages", () => {
    expect(normalizeCveId(" cve-2024-3094 ")).toBe("CVE-2024-3094");
    expect(normalizeCveId("CVE-24-1")).toBeNull();
    expect(findingAge("2026-12-01T10:00:00.000Z", NOW)).toBe("depuis 5 jours");
  });
  it("prefills a plain-text question for Hermès", () => {
    const text = askHermesMessage(finding());
    expect(text).toContain("GHSA-aaaa-bbbb-cccc / CVE-2021-23337");
    expect(text).toContain("lodash@4.17.20 (corrigé en 4.17.21)");
  });
});

describe("search params", () => {
  const views = { conversations: "C", securite: "S", archive: "A" } as const;
  it("keeps only valid values", () => {
    expect(
      parseHermesSearch(
        {
          vue: "securite",
          prefill: "  bonjour ",
          grounding: "security",
          finding: "11111111-1111-4111-8111-111111111111",
          cve: "cve-2024-3094",
        },
        views,
      ),
    ).toEqual({
      vue: "securite",
      prefill: "bonjour",
      grounding: "security",
      finding: "11111111-1111-4111-8111-111111111111",
      cve: "CVE-2024-3094",
    });
    expect(
      parseHermesSearch({ vue: "toString", grounding: "root", finding: "1", cve: 3 }, views),
    ).toEqual({
      vue: undefined,
      prefill: undefined,
      grounding: undefined,
      finding: undefined,
      cve: undefined,
    });
  });
});

describe("watch form", () => {
  it("validates sources, budget and builds the create body", () => {
    expect(parseSources("https://a.fr\n\nhttp://b.fr\n javascript:x ").invalid).toEqual([
      "http://b.fr",
      "javascript:x",
    ]);
    expect(checkBudget({ perRun: "3", monthly: "5" }).ok).toBe(false);
    expect(checkBudget({ perRun: "1", monthly: "0,5" }).ok).toBe(false);
    const draft = {
      ...applyTemplate(emptyDraft(), "competitive"),
      sources: "https://exemple.fr/blog",
      profileId: PROFILE,
    };
    const body = createWatchBody(draft, null);
    expect(body).toEqual({
      ok: true,
      value: expect.objectContaining({
        name: "Veille concurrentielle",
        schedule: "0 7 * * 1",
        profileId: PROFILE,
        budget: { perRunMicros: 500_000, monthlyMicros: 5_000_000 },
        notify: { onDelta: true, minimumPriority: null },
      }),
    });
    expect(createWatchBody({ ...draft, profileId: "" }, null).ok).toBe(false);
  });
});

describe("dossier timeline", () => {
  it("orders sources and analyses newest first and filters unsafe links", () => {
    const timeline = dossierTimeline({
      sources: [
        { source: "nvd", url: null, fetchedAt: "2026-12-01T00:00:00.000Z", excerpt: "" },
        { source: "osv", url: null, fetchedAt: "2026-12-03T00:00:00.000Z", excerpt: "" },
      ],
      analyses: [
        {
          author: "hermes",
          text: "x",
          model: null,
          agentTaskId: null,
          createdAt: "2026-12-02T00:00:00.000Z",
        },
      ],
    });
    expect(timeline.map((entry) => entry.at.slice(8, 10))).toEqual(["03", "02", "01"]);
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("https://nvd.nist.gov/vuln/detail/CVE-2024-3094")).toContain("https://");
  });
});
