import { describe, expect, it } from "vitest";
import { cvss3BaseScore } from "../packages/core/src/security-feeds/cvss.js";
import { FeedHttp } from "../packages/core/src/security-feeds/http.js";
import { createSecurityFeeds } from "../packages/core/src/security-feeds/index.js";
import { readRss } from "../packages/core/src/security-feeds/rss.js";
import { plainText, truncateBytes } from "../packages/core/src/security-feeds/text.js";
import { FeedError, type FeedFailure } from "../packages/core/src/security-ports.js";
import { fakeFetch, hang, json } from "./fixtures/security-feeds/fake-fetch.js";

const EPSS = "https://api.first.org/data/v1/epss?cve=CVE-2021-44228";
const OK_EPSS = {
  data: [{ cve: "CVE-2021-44228", epss: "0.5", percentile: "0.9", date: "2026-12-05" }],
};

async function failure(promise: Promise<unknown>): Promise<FeedFailure> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(FeedError);
  return (error as FeedError).code;
}

function client(
  routes: Parameters<typeof fakeFetch>[0],
  options: { timeoutMs?: number; maxBytes?: number } = {},
) {
  const fake = fakeFetch(routes);
  const http = new FeedHttp({
    fetch: fake.fetch,
    timeoutMs: options.timeoutMs ?? 1_000,
    maxBytes: options.maxBytes ?? 1_024,
  });
  return { http, calls: fake.calls };
}

describe("guarded feed HTTP", () => {
  it("refuses hosts, schemes, ports and credentials outside the allowlist without any request", async () => {
    const { http, calls } = client({});
    for (const url of [
      "http://api.osv.dev/v1/vulns/X",
      "https://osv.dev/v1/vulns/X",
      "https://api.osv.dev.evil.example/v1",
      "https://api.osv.dev:8443/v1/vulns/X",
      "https://user:pass@api.osv.dev/v1/vulns/X",
      "not a url",
    ])
      expect(await failure(http.json("osv", url))).toBe("SOURCE_BLOCKED");
    expect(calls).toHaveLength(0);
  });

  it("sends a generic user agent, never follows redirects and refuses them", async () => {
    const { http, calls } = client({
      [EPSS]: () =>
        new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    });
    expect(await failure(http.json("epss", EPSS))).toBe("SOURCE_BLOCKED");
    expect(calls[0]?.redirect).toBe("manual");
    expect(calls[0]?.headers["user-agent"]).toBe("godseye-security-watch/1.0");
  });

  it("maps 5xx and 429 to FEED_UNAVAILABLE and network errors too, without remote text", async () => {
    for (const status of [500, 503, 429]) {
      const { http } = client({ [EPSS]: () => new Response("secret remote text", { status }) });
      const error = await http.json("epss", EPSS).catch((caught: unknown) => caught);
      expect((error as FeedError).code).toBe("FEED_UNAVAILABLE");
      expect((error as FeedError).message).not.toContain("secret");
    }
    const { http } = client({
      [EPSS]: () => {
        throw new TypeError("fetch failed: getaddrinfo ENOTFOUND");
      },
    });
    expect(await failure(http.json("epss", EPSS))).toBe("FEED_UNAVAILABLE");
  });

  it("returns null on 404 only when allowed", async () => {
    const { http } = client({});
    expect(
      await http.json("osv", "https://api.osv.dev/v1/vulns/X", { allowNotFound: true }),
    ).toBeNull();
    expect(await failure(http.json("osv", "https://api.osv.dev/v1/vulns/X"))).toBe(
      "FEED_UNAVAILABLE",
    );
  });

  it("rejects invalid JSON as FEED_INVALID", async () => {
    const { http } = client({ [EPSS]: () => json("{not json") });
    expect(await failure(http.json("epss", EPSS))).toBe("FEED_INVALID");
  });

  it("caps declared and streamed bodies", async () => {
    const big = "x".repeat(2_000);
    const declared = client({
      [EPSS]: () => new Response(big, { headers: { "content-length": String(big.length) } }),
    });
    expect(await failure(declared.http.text("epss", EPSS))).toBe("FEED_INVALID");
    let pulled = 0;
    const streamed = client({
      [EPSS]: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 1;
              controller.enqueue(new Uint8Array(512));
              if (pulled > 100) controller.close();
            },
          }),
        ),
    });
    expect(await failure(streamed.http.text("epss", EPSS))).toBe("FEED_INVALID");
    expect(pulled).toBeLessThan(10);
  });

  it("times out a request that never answers", async () => {
    const { http } = client({ [EPSS]: hang }, { timeoutMs: 20 });
    expect(await failure(http.json("epss", EPSS))).toBe("TIMED_OUT");
  });

  it("validates payload shapes through the adapters", async () => {
    const fake = fakeFetch({
      [EPSS]: () => json({ data: [{ cve: "CVE-2021-44228", epss: "1.7" }] }),
    });
    const feeds = createSecurityFeeds({ fetch: fake.fetch });
    expect(await failure(feeds.epss(["CVE-2021-44228"]))).toBe("FEED_INVALID");
    const ok = createSecurityFeeds({ fetch: fakeFetch({ [EPSS]: () => json(OK_EPSS) }).fetch });
    expect(await ok.epss(["CVE-2021-44228"])).toEqual([
      { cveId: "CVE-2021-44228", score: 0.5, percentile: 0.9, date: "2026-12-05" },
    ]);
  });
});

describe("CVSS v3 base score", () => {
  it.each([
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", 9.8],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N", 6.1],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H", 10],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:N/A:N", 6.5],
    ["CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H", 7.8],
    ["CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:N/A:N", 5.9],
    ["CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:L/A:N", 6.4],
    ["CVSS:3.1/AV:P/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N", 1.6],
    ["CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N", 0],
    ["CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/E:P/RL:O", 9.8],
  ])("%s = %d", (vector, score) => {
    expect(cvss3BaseScore(vector)).toBe(score);
  });

  it.each([
    "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N",
    "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H",
    "CVSS:3.1/AV:X/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
    "CVSS:3.1/AV:N/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
    "AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
  ])("rejects %s", (vector) => {
    expect(cvss3BaseScore(vector)).toBeNull();
  });
});

describe("RSS reader and text helpers", () => {
  it("reads items with CDATA, numeric and named entities", () => {
    const items = readRss(
      `<rss version="2.0"><channel><item><title>A &amp; B &#233;t&#xE9; &unknown;</title>` +
        `<link> https://x/ </link><description><![CDATA[<p>raw &amp; kept</p>]]> tail &lt;b&gt;</description>` +
        `<pubDate>Fri, 05 Dec 2026 14:12:00 +0000</pubDate><guid isPermaLink="true">g</guid></item></channel></rss>`,
    );
    expect(items).toEqual([
      {
        title: "A & B été &unknown;",
        link: "https://x/",
        description: "<p>raw &amp; kept</p> tail <b>",
        pubDate: "Fri, 05 Dec 2026 14:12:00 +0000",
        guid: "g",
      },
    ]);
    expect(plainText(items?.[0]?.description ?? "")).toBe("raw & kept tail");
  });

  it("refuses documents declaring a DTD or entities, and non-RSS documents", () => {
    expect(
      readRss(
        `<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss><channel><item><title>&x;</title></item></channel></rss>`,
      ),
    ).toBeNull();
    expect(readRss("<html><body>nope</body></html>")).toBeNull();
  });

  it("truncates on UTF-8 byte boundaries", () => {
    expect(truncateBytes("ééé", 5)).toBe("éé");
    expect(truncateBytes("abc", 10)).toBe("abc");
  });
});
