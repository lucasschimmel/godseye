import { describe, expect, it } from "vitest";
import type { OsvAffected } from "../packages/core/src/security-ports.js";
import { computePriority, severityFromScore } from "../packages/core/src/security-priority.js";
import {
  evaluateAffected,
  inRange,
  normalizePackageName,
} from "../packages/core/src/security-ranges.js";
import {
  compareApk,
  compareDpkg,
  comparePep440,
  compareSemver,
  type VersionComparator,
} from "../packages/core/src/security-versions.js";

/** Asserts a strictly ascending chain, in both directions. */
function ascending(compare: VersionComparator, versions: string[]) {
  for (let i = 0; i < versions.length - 1; i++) {
    const a = versions[i] as string;
    const b = versions[i + 1] as string;
    expect(compare(a, b), `${a} < ${b}`).toBeLessThan(0);
    expect(compare(b, a), `${b} > ${a}`).toBeGreaterThan(0);
  }
}

describe("semver comparator", () => {
  it("orders the SemVer 2.0 precedence example", () => {
    ascending(compareSemver, [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "1.0.1",
      "1.2.0",
      "1.10.0",
      "2.0.0",
    ]);
  });
  it("ignores build metadata, tolerates a leading v and large numbers", () => {
    expect(compareSemver("1.0.0+build.1", "1.0.0+build.2")).toBe(0);
    expect(compareSemver("v1.2.3", "1.2.3")).toBe(0);
    expect(compareSemver("1.2", "1.2.0")).toBe(0);
    expect(compareSemver("99999999999999999999.0.0", "99999999999999999998.0.0")).toBeGreaterThan(
      0,
    );
  });
  it("refuses to compare what it cannot parse", () => {
    expect(compareSemver("not-a-version", "1.0.0")).toBeNull();
    expect(compareSemver("1.0.0", "1.0.0.0")).toBeNull();
  });
});

describe("PEP 440 comparator", () => {
  it("orders dev, pre, release and post releases", () => {
    ascending(comparePep440, [
      "1.0.dev0",
      "1.0a1",
      "1.0a2.dev1",
      "1.0a2",
      "1.0b1",
      "1.0rc1",
      "1.0",
      "1.0+local.1",
      "1.0.post1.dev0",
      "1.0.post1",
      "1.1.dev1",
      "1.1",
      "1!0.1",
    ]);
  });
  it("normalizes spellings and trailing zeros", () => {
    expect(comparePep440("1.0", "1.0.0")).toBe(0);
    expect(comparePep440("1.0RC1", "1.0rc1")).toBe(0);
    expect(comparePep440("1.0c1", "1.0rc1")).toBe(0);
    expect(comparePep440("1.0-1", "1.0.post1")).toBe(0);
    expect(comparePep440("2.0.0rc2", "2.0.0")).toBeLessThan(0);
    expect(comparePep440("banana", "1.0")).toBeNull();
  });
});

describe("dpkg comparator", () => {
  it("honours epochs, tilde and revisions", () => {
    ascending(compareDpkg, [
      "1.0~rc1",
      "1.0",
      "1.0-1",
      "1.0-1+deb12u1",
      "1.0-2",
      "1.0a",
      "1.0+b1",
      "1.1",
      "1:0.9",
    ]);
    expect(compareDpkg("1.0~~", "1.0~")).toBeLessThan(0);
    expect(compareDpkg("1.0~", "1.0")).toBeLessThan(0);
    expect(compareDpkg("3.0.11-1~deb12u2", "3.0.11-1")).toBeLessThan(0);
    expect(compareDpkg("3.0.15-1~deb12u1", "3.0.11-1~deb12u2")).toBeGreaterThan(0);
  });
  it("treats an absent revision like 0 and leading zeros as equal", () => {
    expect(compareDpkg("1.0", "1.0-0")).toBe(0);
    expect(compareDpkg("0:1.0", "1.0")).toBe(0);
    expect(compareDpkg("1.001", "1.1")).toBe(0);
    expect(compareDpkg("1.0", "1.0 bad")).toBeNull();
  });
});

describe("apk comparator", () => {
  it("orders parts, letters, suffixes and revisions like apk-tools", () => {
    ascending(compareApk, [
      "1.2",
      "1.2a",
      "1.2b",
      "1.2.3_alpha",
      "1.2.3_beta2",
      "1.2.3_pre1",
      "1.2.3_rc1",
      "1.2.3_rc2",
      "1.2.3",
      "1.2.3-r1",
      "1.2.3_git20240101",
      "1.2.3_p1",
      "1.2.3_p1-r3",
      "1.9",
      "1.10",
    ]);
    expect(compareApk("1.2.3-r0", "1.2.3-r1")).toBeLessThan(0);
    expect(compareApk("1.2.3_rc1", "1.2.3")).toBeLessThan(0);
    expect(compareApk("1.2.3", "1.2.3_p1")).toBeLessThan(0);
    expect(compareApk("1.2a", "1.2b")).toBeLessThan(0);
    expect(compareApk("1.10", "1.9")).toBeGreaterThan(0);
  });
  it("treats an absent revision like r0 and ignores a commit marker", () => {
    expect(compareApk("1.2.3", "1.2.3-r0")).toBe(0);
    expect(compareApk("1.2.3~abc123-r1", "1.2.3-r1")).toBe(0);
  });
  it("refuses to compare what it cannot parse", () => {
    expect(compareApk("1.2.3", "1.2.3_foo")).toBeNull();
    expect(compareApk("v1.2", "1.2")).toBeNull();
    expect(compareApk("1.2.3-1", "1.2.3")).toBeNull();
  });
});

describe("OSV range evaluation", () => {
  const npm = (events: OsvAffected["ranges"], versions?: string[]): OsvAffected[] => [
    { package: { ecosystem: "npm", name: "lodash" }, ranges: events, versions },
  ];
  it("follows introduced/fixed and reports the next fixed version", () => {
    const affected = npm([
      {
        type: "SEMVER",
        events: [
          { introduced: "0" },
          { fixed: "4.17.21" },
          { introduced: "5.0.0" },
          { fixed: "5.0.3" },
        ],
      },
    ]);
    expect(evaluateAffected("npm", "lodash", "4.17.20", affected)).toEqual({
      affected: true,
      fixedIn: "4.17.21",
      verified: true,
    });
    expect(evaluateAffected("npm", "lodash", "4.17.21", affected).affected).toBe(false);
    expect(evaluateAffected("npm", "lodash", "5.0.1", affected)).toEqual({
      affected: true,
      fixedIn: "5.0.3",
      verified: true,
    });
    expect(evaluateAffected("npm", "Lodash", "5.0.3", affected).affected).toBe(false);
  });
  it("treats a prerelease of the fixed version as still affected", () => {
    const affected = npm([
      { type: "SEMVER", events: [{ introduced: "1.0.0" }, { fixed: "2.0.0" }] },
    ]);
    expect(evaluateAffected("npm", "lodash", "2.0.0-rc.1", affected).affected).toBe(true);
    expect(evaluateAffected("npm", "lodash", "1.0.0-beta", affected).affected).toBe(false);
  });
  it("handles last_affected and limit", () => {
    const compare = compareSemver;
    expect(inRange("1.5.0", [{ introduced: "1.0.0" }, { last_affected: "1.5.0" }], compare)).toBe(
      true,
    );
    expect(inRange("1.5.1", [{ introduced: "1.0.0" }, { last_affected: "1.5.0" }], compare)).toBe(
      false,
    );
    expect(inRange("3.0.0", [{ introduced: "0" }, { limit: "2.0.0" }], compare)).toBe(false);
    expect(inRange("1.0.0", [{ introduced: "0" }, { limit: "2.0.0" }], compare)).toBe(true);
  });
  it("uses explicit versions and flags unknown-ecosystem ranges as unverified", () => {
    const maven: OsvAffected[] = [
      {
        package: { ecosystem: "Maven", name: "org.example:lib" },
        ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "2.0" }] }],
        versions: ["1.0"],
      },
    ];
    expect(evaluateAffected("Maven", "org.example:lib", "1.0", maven)).toEqual({
      affected: true,
      fixedIn: null,
      verified: true,
    });
    expect(evaluateAffected("Maven", "org.example:lib", "1.5", maven)).toEqual({
      affected: true,
      fixedIn: null,
      verified: false,
    });
    // Exact event matches still decide without a comparator.
    expect(evaluateAffected("Maven", "org.example:lib", "2.0", maven).affected).toBe(false);
  });
  it("evaluates Alpine ranges with only introduced/fixed events", () => {
    const alpine: OsvAffected[] = [
      {
        package: { ecosystem: "Alpine:v3.19", name: "openssl" },
        ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "3.1.4-r5" }] }],
      },
    ];
    expect(evaluateAffected("Alpine", "openssl", "3.1.4-r4", alpine)).toEqual({
      affected: true,
      fixedIn: "3.1.4-r5",
      verified: true,
    });
    expect(evaluateAffected("Alpine", "openssl", "3.1.4-r5", alpine).affected).toBe(false);
    expect(evaluateAffected("Alpine", "openssl", "3.1.5-r0", alpine).affected).toBe(false);
  });
  it("matches Debian releases and PEP 503 names", () => {
    const debian: OsvAffected[] = [
      {
        package: { ecosystem: "Debian:12", name: "openssl" },
        ranges: [
          { type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "3.0.15-1~deb12u1" }] },
        ],
      },
    ];
    expect(evaluateAffected("Debian", "openssl", "3.0.11-1~deb12u2", debian)).toEqual({
      affected: true,
      fixedIn: "3.0.15-1~deb12u1",
      verified: true,
    });
    const pypi: OsvAffected[] = [
      {
        package: { ecosystem: "PyPI", name: "Django_REST.framework" },
        ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "3.15.2" }] }],
      },
    ];
    expect(evaluateAffected("PyPI", "django-rest-framework", "3.15.2rc1", pypi).affected).toBe(
      true,
    );
    expect(normalizePackageName("PyPI", "Foo__Bar.baz")).toBe("foo-bar-baz");
  });
  it("skips GIT ranges and unparsable events", () => {
    const affected = npm([
      { type: "GIT", events: [{ introduced: "abc" }] },
      { type: "SEMVER", events: [{ introduced: "garbage" }] },
    ]);
    expect(evaluateAffected("npm", "lodash", "1.0.0", affected).affected).toBe(false);
  });
});

describe("priority", () => {
  const base = {
    severity: "high" as const,
    kev: null,
    epssScore: null,
    exposure: "private" as const,
    scope: "runtime" as const,
    fixedIn: null,
  };
  it("maps severity and adjusts by exposure, EPSS and scope", () => {
    expect(computePriority(base)).toEqual({ priority: "P2", reasons: ["severity-high"] });
    expect(computePriority({ ...base, exposure: "public", epssScore: 0.2 }).priority).toBe("P1");
    expect(computePriority({ ...base, severity: "low", scope: "development" }).priority).toBe("P4");
    expect(computePriority({ ...base, severity: "medium", scope: "development" })).toEqual({
      priority: "P4",
      reasons: ["severity-medium", "development-only"],
    });
  });
  it("pins KEV findings to P1, even development-only ones", () => {
    const result = computePriority({
      ...base,
      severity: "low",
      scope: "development",
      kev: { ransomware: true },
      fixedIn: "2.0.0",
    });
    expect(result.priority).toBe("P1");
    expect(result.reasons).toEqual([
      "severity-low",
      "development-only",
      "kev",
      "kev-ransomware",
      "fix-available",
    ]);
  });
  it("derives severity from CVSS with the declared level as fallback", () => {
    expect(severityFromScore(9.8)).toBe("critical");
    expect(severityFromScore(7)).toBe("high");
    expect(severityFromScore(4)).toBe("medium");
    expect(severityFromScore(0.1)).toBe("low");
    expect(severityFromScore(0)).toBe("unknown");
    expect(severityFromScore(null, "medium")).toBe("medium");
  });
});
