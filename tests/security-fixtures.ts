import type { SubmitInventoryInput } from "@godseye/contracts";
import type {
  EpssEntry,
  FetchedAdvisory,
  FetchedBulletin,
  KevEntry,
  PackageRef,
  SecurityFeeds,
} from "../packages/core/src/security-ports.js";
import { evaluateAffected } from "../packages/core/src/security-ranges.js";

export const CVE = "CVE-2021-23337";
export const GHSA = "GHSA-35jh-r3h4-6jhm";

export function lodashAdvisory(overrides: Partial<FetchedAdvisory> = {}): FetchedAdvisory {
  return {
    id: GHSA,
    aliases: [CVE],
    summary: "Command Injection in lodash",
    details: "lodash versions prior to 4.17.21 are vulnerable to Command Injection via template.",
    severity: { score: 7.2, vector: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H" },
    affected: [
      {
        package: { ecosystem: "npm", name: "lodash" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }],
      },
    ],
    references: [{ type: "ADVISORY", url: `https://nvd.nist.gov/vuln/detail/${CVE}` }],
    publishedAt: "2021-02-15T00:00:00Z",
    modifiedAt: "2024-01-01T00:00:00Z",
    withdrawnAt: null,
    ...overrides,
  };
}

/** In-memory feeds: answers from the advisories and lists the test controls; counts calls. */
export function fakeFeeds() {
  const state = {
    advisories: [lodashAdvisory()],
    kev: [] as KevEntry[],
    epss: [] as EpssEntry[],
    bulletins: [] as FetchedBulletin[],
    calls: { query: 0, advisory: 0, nvd: 0, epss: 0 },
    failKev: null as Error | null,
  };
  const feeds: SecurityFeeds = {
    async queryAdvisories(components: readonly PackageRef[]) {
      state.calls.query++;
      return components.map((component) =>
        state.advisories
          .filter(
            (advisory) =>
              evaluateAffected(
                component.ecosystem,
                component.name,
                component.version,
                advisory.affected,
              ).affected,
          )
          .map((advisory) => advisory.id),
      );
    },
    async advisory(id: string) {
      state.calls.advisory++;
      return state.advisories.find((a) => a.id === id || a.aliases.includes(id)) ?? null;
    },
    async kev() {
      if (state.failKev) throw state.failKev;
      return state.kev;
    },
    async epss(cveIds: readonly string[]) {
      state.calls.epss++;
      return state.epss.filter((entry) => cveIds.includes(entry.cveId));
    },
    async nvd(cveId: string) {
      state.calls.nvd++;
      return {
        source: "nvd" as const,
        url: `https://nvd.nist.gov/vuln/detail/${cveId}`,
        fetchedAt: "2026-12-01T00:00:00.000Z",
        excerpt: "Lodash versions prior to 4.17.21 are vulnerable to Command Injection.",
      };
    },
    async certFr() {
      return state.bulletins;
    },
  };
  return { feeds, state };
}

export function inventory(
  version: string,
  overrides: Partial<SubmitInventoryInput["asset"]> = {},
  extra: SubmitInventoryInput["components"] = [],
): SubmitInventoryInput {
  return {
    asset: {
      key: "image:registry/app",
      kind: "image",
      label: "App image",
      exposure: "public",
      ...overrides,
    },
    source: "sbom",
    reference: `sha256:${version}`,
    components: [
      { ecosystem: "npm", name: "lodash", version, scope: "runtime", direct: true },
      ...extra,
    ],
  };
}

export const owner = { id: "owner-1", kind: "owner" as const, projectIds: [] };
export const service = { id: "svc-1", kind: "service" as const, projectIds: [] };
let counter = 0;
export const idempotencyKey = () => `security-test-key-${++counter}-${Date.now()}`;
