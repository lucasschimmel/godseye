import { describe, expect, it } from "vitest";
import { createSecurityFeeds } from "../packages/core/src/security-feeds/index.js";
import { KEV_URL } from "../packages/core/src/security-feeds/signals.js";
import { FeedError } from "../packages/core/src/security-ports.js";
import { fakeFetch, fixture, json, xml } from "./fixtures/security-feeds/fake-fetch.js";

const OSV_BATCH = "https://api.osv.dev/v1/querybatch";
const NOW = new Date("2026-12-06T10:00:00.000Z");
const AVIS_FEED = "https://www.cert.ssi.gouv.fr/avis/feed/";
const ALERTE_FEED = "https://www.cert.ssi.gouv.fr/alerte/feed/";

describe("OSV adapter", () => {
  it("queries in order, skips generic components and follows page tokens", async () => {
    const fake = fakeFetch({
      [OSV_BATCH]: (call) => {
        const queries = (call.body as { queries: { page_token?: string }[] }).queries;
        if (queries[0]?.page_token === "page-2-token")
          return json({
            results: [{ vulns: [{ id: "PYSEC-2024-2" }, { id: "bad id with spaces" }] }],
          });
        return json(fixture("osv-querybatch.json"));
      },
    });
    const feeds = createSecurityFeeds({ fetch: fake.fetch });
    const ids = await feeds.queryAdvisories([
      { ecosystem: "npm", name: "axios", version: "1.5.0" },
      { ecosystem: "generic", name: "nginx", version: "1.25.0" },
      { ecosystem: "Go", name: "example.com/mod", version: "1.0.0" },
      { ecosystem: "PyPI", name: "example", version: "2.3.0" },
    ]);
    expect(ids).toEqual([["GHSA-wf5p-g6vw-rhxx"], [], [], ["PYSEC-2024-1", "PYSEC-2024-2"]]);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.method).toBe("POST");
    expect(fake.calls[0]?.body).toEqual({
      queries: [
        { package: { ecosystem: "npm", name: "axios" }, version: "1.5.0" },
        { package: { ecosystem: "Go", name: "example.com/mod" }, version: "1.0.0" },
        { package: { ecosystem: "PyPI", name: "example" }, version: "2.3.0" },
      ],
    });
  });

  it("splits batches at 1000 queries and bounds pagination to 10 pages", async () => {
    let calls = 0;
    const fake = fakeFetch({
      [OSV_BATCH]: (call) => {
        calls += 1;
        const queries = (call.body as { queries: unknown[] }).queries;
        return json({ results: queries.map(() => ({ next_page_token: "again" })) });
      },
    });
    const feeds = createSecurityFeeds({ fetch: fake.fetch });
    const refs = Array.from({ length: 1_001 }, (_, index) => ({
      ecosystem: "npm" as const,
      name: `pkg-${index}`,
      version: "1.0.0",
    }));
    const ids = await feeds.queryAdvisories(refs);
    expect(ids).toHaveLength(1_001);
    expect(calls).toBe(20);
    expect((fake.calls[0]?.body as { queries: unknown[] } | undefined)?.queries).toHaveLength(
      1_000,
    );
  });

  it("rejects a result count that does not match the batch", async () => {
    const feeds = createSecurityFeeds({
      fetch: fakeFetch({ [OSV_BATCH]: () => json({ results: [] }) }).fetch,
    });
    await expect(
      feeds.queryAdvisories([{ ecosystem: "npm", name: "a", version: "1" }]),
    ).rejects.toMatchObject({
      code: "FEED_INVALID",
    });
  });

  it("normalizes a GHSA record and computes the v3 score", async () => {
    const fake = fakeFetch({
      "https://api.osv.dev/v1/vulns/GHSA-wf5p-g6vw-rhxx": () => json(fixture("osv-vuln-ghsa.json")),
    });
    const advisory = await createSecurityFeeds({ fetch: fake.fetch }).advisory(
      "GHSA-wf5p-g6vw-rhxx",
    );
    expect(advisory).toMatchObject({
      id: "GHSA-wf5p-g6vw-rhxx",
      aliases: ["CVE-2023-45857"],
      severity: {
        score: 6.5,
        vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:N/A:N",
        level: "medium",
      },
      publishedAt: "2023-11-08T21:30:37Z",
      modifiedAt: "2024-11-25T19:56:07.123Z",
      withdrawnAt: null,
    });
    expect(advisory?.affected).toEqual([
      {
        package: { ecosystem: "npm", name: "axios", purl: "pkg:npm/axios" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "0.8.1" }, { fixed: "0.28.0" }] }],
        database_specific: { source: "https://github.com/github/advisory-database" },
      },
    ]);
    expect(advisory?.references.map((reference) => reference.type)).toEqual([
      "ADVISORY",
      "PACKAGE",
    ]);
  });

  it("keeps a v4 vector with a null score and the declared level", async () => {
    const fake = fakeFetch({
      "https://api.osv.dev/v1/vulns/GHSA-xxxx-v4v4-only": () => json(fixture("osv-vuln-v4.json")),
    });
    const advisory = await createSecurityFeeds({ fetch: fake.fetch }).advisory(
      "GHSA-xxxx-v4v4-only",
    );
    expect(advisory?.severity).toEqual({
      score: null,
      vector: "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N",
      level: "high",
    });
    expect(advisory?.affected[0]?.ranges?.[0]?.events).toEqual([
      { introduced: "0" },
      { last_affected: "2.3.1" },
    ]);
    expect(advisory?.affected[0]?.versions).toEqual(["2.3.0", "2.3.1"]);
  });

  it("returns null for unknown or malformed ids and truncates long text", async () => {
    const long = {
      id: "GHSA-long-long-long",
      modified: "2026-01-01T00:00:00Z",
      summary: "s".repeat(5_000),
      details: "d".repeat(40_000),
    };
    const fake = fakeFetch({
      "https://api.osv.dev/v1/vulns/GHSA-long-long-long": () => json(long),
    });
    const feeds = createSecurityFeeds({ fetch: fake.fetch });
    expect(await feeds.advisory("GHSA-unknown-0000")).toBeNull();
    expect(await feeds.advisory("../../etc/passwd")).toBeNull();
    const advisory = await feeds.advisory("GHSA-long-long-long");
    expect(advisory?.summary).toHaveLength(2_000);
    expect(advisory?.details).toHaveLength(32_768);
    expect(fake.calls.map((call) => call.url)).not.toContain(
      "https://api.osv.dev/v1/vulns/..%2F..%2Fetc%2Fpasswd",
    );
  });

  it("rejects a record missing required fields", async () => {
    const fake = fakeFetch({
      "https://api.osv.dev/v1/vulns/GHSA-aaaa-bbbb-cccc": () => json({ id: "GHSA-aaaa-bbbb-cccc" }),
    });
    const error = await createSecurityFeeds({ fetch: fake.fetch })
      .advisory("GHSA-aaaa-bbbb-cccc")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FeedError);
    expect((error as FeedError).code).toBe("FEED_INVALID");
  });
});

describe("KEV and EPSS adapters", () => {
  it("parses the KEV catalog, skipping malformed entries", async () => {
    const feeds = createSecurityFeeds({
      fetch: fakeFetch({ [KEV_URL]: () => json(fixture("cisa-kev.json")) }).fetch,
    });
    const entries = await feeds.kev();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      cveId: "CVE-2021-44228",
      vendor: "Apache",
      product: "Log4j2",
      name: "Apache Log4j2 Remote Code Execution Vulnerability",
      dateAdded: "2021-12-10",
      dueDate: "2021-12-24",
      ransomware: true,
      notes: "https://logging.apache.org/log4j/2.x/security.html",
    });
    expect(entries[1]?.ransomware).toBe(false);
  });

  it("refuses a KEV document of the wrong shape", async () => {
    const feeds = createSecurityFeeds({
      fetch: fakeFetch({ [KEV_URL]: () => json({ items: [] }) }).fetch,
    });
    await expect(feeds.kev()).rejects.toMatchObject({ code: "FEED_INVALID" });
  });

  it("parses EPSS strings into numbers and batches by 100 ids", async () => {
    const ids = Array.from({ length: 150 }, (_, index) => `CVE-2026-${String(10_000 + index)}`);
    const fake = fakeFetch({});
    const routed = async (input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url.startsWith("https://api.first.org/data/v1/epss?cve=CVE-2021-44228"))
        return json(fixture("epss.json"));
      if (url.startsWith("https://api.first.org/data/v1/epss?cve=")) {
        await fake.fetch(input, init);
        return json({ data: [] });
      }
      return new Response(null, { status: 404 });
    };
    const feeds = createSecurityFeeds({ fetch: routed as typeof fetch });
    expect(await feeds.epss(["CVE-2021-44228", "CVE-2023-4863", "nonsense"])).toEqual([
      { cveId: "CVE-2021-44228", score: 0.94401, percentile: 0.99999, date: "2026-12-05" },
      { cveId: "CVE-2023-4863", score: 0.00342, percentile: 0.712, date: "2026-12-05" },
    ]);
    await feeds.epss(ids);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.url.split("=")[1]?.split(",")).toHaveLength(100);
    expect(await feeds.epss([])).toEqual([]);
  });
});

describe("NVD adapter", () => {
  const URL_FOR = (id: string) => `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${id}`;

  it("builds a bounded excerpt with description, CVSS and CWE ids", async () => {
    const fake = fakeFetch({ [URL_FOR("CVE-2021-44228")]: () => json(fixture("nvd-cve.json")) });
    const feeds = createSecurityFeeds({
      fetch: fake.fetch,
      now: () => NOW,
      sleep: async () => undefined,
    });
    const source = await feeds.nvd("CVE-2021-44228");
    expect(source).toMatchObject({
      source: "nvd",
      url: "https://nvd.nist.gov/vuln/detail/CVE-2021-44228",
      fetchedAt: NOW.toISOString(),
    });
    expect(source?.excerpt).toContain("Apache Log4j2 2.0-beta9");
    expect(source?.excerpt).not.toContain("Las funciones");
    expect(source?.excerpt).toContain("CVSS 3.1: 10 CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H");
    expect(source?.excerpt).toContain("CWE: CWE-917, CWE-502");
    expect(new TextEncoder().encode(source?.excerpt).byteLength).toBeLessThanOrEqual(4_096);
    expect(fake.calls[0]?.headers.apikey).toBeUndefined();
  });

  it("returns null when unknown and sends the API key only when configured", async () => {
    const fake = fakeFetch({ [URL_FOR("CVE-2099-0001")]: () => json(fixture("nvd-empty.json")) });
    const feeds = createSecurityFeeds({
      fetch: fake.fetch,
      nvdApiKey: "nvd-key-placeholder",
      sleep: async () => undefined,
    });
    expect(await feeds.nvd("CVE-2099-0001")).toBeNull();
    expect(await feeds.nvd("CVE-2099-0002")).toBeNull();
    expect(await feeds.nvd("not-a-cve")).toBeNull();
    expect(fake.calls[0]?.headers.apikey).toBe("nvd-key-placeholder");
    expect(fake.calls).toHaveLength(2);
  });

  it("spaces anonymous calls at least 6 seconds apart", async () => {
    let clock = NOW.getTime();
    const sleeps: number[] = [];
    const fake = fakeFetch({ [URL_FOR("CVE-2099-0001")]: () => json(fixture("nvd-empty.json")) });
    const feeds = createSecurityFeeds({
      fetch: fake.fetch,
      now: () => new Date(clock),
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    await Promise.all([
      feeds.nvd("CVE-2099-0001"),
      feeds.nvd("CVE-2099-0001"),
      feeds.nvd("CVE-2099-0001"),
    ]);
    expect(sleeps).toEqual([6_000, 6_000]);
    clock += 10_000;
    await feeds.nvd("CVE-2099-0001");
    expect(sleeps).toHaveLength(2);
  });
});

describe("CERT-FR adapter", () => {
  it("merges avis and alertes newest first, with CVE ids from text or the bulletin JSON", async () => {
    const fake = fakeFetch({
      [AVIS_FEED]: () => xml(fixture("certfr-avis.xml")),
      [ALERTE_FEED]: () => xml(fixture("certfr-alerte.xml")),
      "https://www.cert.ssi.gouv.fr/avis/CERTFR-2026-AVI-1198/json/": () =>
        json(fixture("certfr-bulletin.json")),
      "https://www.cert.ssi.gouv.fr/alerte/CERTFR-2026-ALE-014/json/": () =>
        new Response("boom", { status: 500 }),
    });
    const feeds = createSecurityFeeds({ fetch: fake.fetch });
    const bulletins = await feeds.certFr();
    expect(bulletins.map((bulletin) => [bulletin.id, bulletin.kind, bulletin.cveIds])).toEqual([
      ["CERTFR-2026-ALE-014", "alerte", []],
      ["CERTFR-2026-AVI-1201", "avis", ["CVE-2026-1234", "CVE-2026-56789"]],
      ["CERTFR-2026-AVI-1198", "avis", ["CVE-2026-20001"]],
    ]);
    const [alerte, openssl, edge] = bulletins;
    expect(alerte).toMatchObject({
      source: "cert-fr",
      title: "Vulnérabilité dans Ivanti Connect Secure",
      url: "https://www.cert.ssi.gouv.fr/alerte/CERTFR-2026-ALE-014/",
      publishedAt: "2026-12-06T06:45:00.000Z",
    });
    expect(openssl?.title).toBe(
      "Multiples vulnérabilités dans OpenSSL & LibreSSL (05 décembre 2026)",
    );
    expect(openssl?.summary).toContain("OpenSSL & LibreSSL");
    expect(openssl?.summary).not.toContain("<");
    expect(openssl?.summary).not.toContain("alert(1)");
    expect(edge?.summary).toBe(
      "Une vulnérabilité a été découverte. Elle permet un contournement &unknown;.",
    );
    expect(feeds.diagnostics()).toEqual({ certFrDetailFailures: 1 });
  });

  it("refuses a feed that is not RSS", async () => {
    const fake = fakeFetch({
      [AVIS_FEED]: () => xml("<html>maintenance</html>"),
      [ALERTE_FEED]: () => xml(fixture("certfr-alerte.xml")),
    });
    await expect(createSecurityFeeds({ fetch: fake.fetch }).certFr()).rejects.toMatchObject({
      code: "FEED_INVALID",
    });
  });
});
