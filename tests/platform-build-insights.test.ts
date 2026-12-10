import {
  PlatformBuildDetail,
  PlatformBuildInsights,
  type PlatformBuildView,
} from "@godseye/contracts";
import {
  jobTrend,
  PlatformBuildHistory,
  type PlatformBuildRecord,
  type PlatformBuildSource,
  PlatformBuilds,
  testRankings,
} from "@godseye/core";
import { openStore, type Store, schema } from "@godseye/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JenkinsClient } from "../apps/control-api/src/delivery/jenkins-client.js";
import { JenkinsPlatformBuildSource } from "../apps/control-api/src/delivery/platform-builds-source.js";

const BASE = "http://10.20.1.10:8080";
const NOW = new Date("2026-12-10T12:00:00.000Z");
const owner = { id: "owner", kind: "owner", projectIds: [] } as const;
const HOUR = 60 * 60 * 1000;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sourceFor = (request: typeof fetch) =>
  new JenkinsPlatformBuildSource(
    new JenkinsClient(
      { baseUrl: BASE, user: "reader", apiToken: "placeholder", jobName: "x" },
      request,
    ),
    BASE,
    50,
  );
const report = (cases: { name: string; status: string; errorDetails?: string | null }[]) => ({
  passCount: cases.filter((c) => c.status === "PASSED").length,
  failCount: cases.filter((c) => c.status === "FAILED" || c.status === "REGRESSION").length,
  skipCount: 0,
  suites: [{ cases: cases.map((c) => ({ className: "tests/a.test.ts", ...c })) }],
});

describe("Jenkins build detail", () => {
  it("maps stages and failed tests, keeping only the head of each assertion message", async () => {
    const source = sourceFor(async (input) => {
      const url = String(input);
      if (url.includes("/wfapi/describe"))
        return jsonResponse({
          stages: [
            {
              name: "Static checks",
              status: "SUCCESS",
              startTimeMillis: 1_000,
              durationMillis: 5_000,
            },
            { name: "Build", status: "FAILED", startTimeMillis: 6_000, durationMillis: 2_000 },
            {
              name: "Browser journeys",
              status: "NOT_EXECUTED",
              startTimeMillis: 0,
              durationMillis: 0,
            },
          ],
        });
      return jsonResponse(
        report([
          { name: "passes", status: "PASSED" },
          {
            name: "breaks",
            status: "REGRESSION",
            errorDetails: "expected 1\nreceived 2\nat x\nat y",
          },
        ]),
      );
    });

    const detail = await source.buildDetail("godseye-platform", 12);

    expect(detail.stages).toEqual({
      state: "observed",
      stages: [
        {
          name: "Static checks",
          status: "SUCCESS",
          startedAt: new Date(1_000).toISOString(),
          durationMs: 5_000,
        },
        {
          name: "Build",
          status: "FAILED",
          startedAt: new Date(6_000).toISOString(),
          durationMs: 2_000,
        },
        { name: "Browser journeys", status: "NOT_EXECUTED", startedAt: null, durationMs: 0 },
      ],
    });
    expect(detail.tests).toEqual({
      state: "observed",
      passed: 1,
      failed: 1,
      skipped: 0,
      failures: [
        { className: "tests/a.test.ts", name: "breaks", message: "expected 1\nreceived 2\nat x" },
      ],
    });
  });

  it("reports a build without a JUnit report as none and a missing stage plugin as NOT_FOUND", async () => {
    const source = sourceFor(async () => new Response("", { status: 404 }));

    const detail = await source.buildDetail("godseye-platform", 3);

    expect(detail).toEqual({
      stages: { state: "unavailable", reason: "NOT_FOUND" },
      tests: { state: "none" },
    });
  });

  it("treats an unknown stage status as an unreadable answer, not as a running stage", async () => {
    const source = sourceFor(async (input) =>
      String(input).includes("wfapi")
        ? jsonResponse({
            stages: [{ name: "x", status: "WEIRD", startTimeMillis: 1, durationMillis: 1 }],
          })
        : jsonResponse(report([])),
    );

    const detail = await source.buildDetail("godseye-platform", 3);

    expect(detail.stages).toEqual({ state: "unavailable", reason: "INVALID" });
  });

  it("caps the failure list while keeping the exact failed count", async () => {
    const cases = Array.from({ length: 40 }, (_, i) => ({ name: `t${i}`, status: "FAILED" }));
    const source = sourceFor(async (input) =>
      String(input).includes("wfapi") ? jsonResponse({ stages: [] }) : jsonResponse(report(cases)),
    );

    const detail = PlatformBuildDetail.parse({
      job: "godseye-platform",
      number: 1,
      ...(await source.buildDetail("godseye-platform", 1)),
    });

    expect(detail.tests).toMatchObject({ state: "observed", failed: 40 });
    expect(detail.tests.state === "observed" && detail.tests.failures).toHaveLength(25);
  });
});

describe("PlatformBuilds.detail", () => {
  const source: PlatformBuildSource = {
    recentBuilds: async () => [],
    buildDetail: async () => ({
      stages: { state: "observed", stages: [] },
      tests: { state: "none" },
    }),
  };

  it("refuses a job outside the platform jobs", async () => {
    const builds = new PlatformBuilds({ mode: "server", source });

    await expect(builds.detail(owner, "godseye-app-build", 1)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("answers 503 when Jenkins is not connected", async () => {
    const builds = new PlatformBuilds({ mode: "local", source });

    await expect(builds.detail(owner, "godseye-platform", 1)).rejects.toMatchObject({
      status: 503,
    });
  });

  it("returns the drill-down of a platform build to the owner", async () => {
    const builds = new PlatformBuilds({ mode: "server", source });

    expect(await builds.detail(owner, "godseye-platform", 4)).toEqual({
      job: "godseye-platform",
      number: 4,
      stages: { state: "observed", stages: [] },
      tests: { state: "none" },
    });
  });
});

const record = (number: number, hoursAgo: number, patch: Partial<PlatformBuildRecord> = {}) => ({
  job: "godseye-platform",
  number,
  result: "SUCCESS" as const,
  startedAt: new Date(NOW.getTime() - hoursAgo * HOUR),
  durationMs: 10 * 60_000,
  commitSha: null,
  failedStage: null,
  failedTests: [],
  ...patch,
});

describe("platform build trends", () => {
  it("leaves aborted builds out of the success rate", () => {
    const trend = jobTrend(
      "godseye-platform",
      [record(1, 30), record(2, 20, { result: "FAILURE" }), record(3, 10, { result: "ABORTED" })],
      NOW,
    );

    expect(trend.successRate7d).toBe(0.5);
  });

  it("reports no rate for a window without a decisive build", () => {
    const trend = jobTrend("godseye-platform", [record(1, 24 * 20)], NOW);

    expect([trend.successRate7d, trend.successRate30d]).toEqual([null, 1]);
  });

  it("measures recovery from the first red build to the end of the next green one", () => {
    const trend = jobTrend(
      "godseye-platform",
      [
        record(1, 10, { result: "FAILURE" }),
        record(2, 8, { result: "UNSTABLE" }),
        record(3, 6, { durationMs: HOUR }),
        record(4, 4, { result: "FAILURE" }),
      ],
      NOW,
    );

    expect(trend.meanTimeToRecoveryMs).toBe(5 * HOUR);
  });

  it("orders the series oldest first and takes the median of green durations", () => {
    const trend = jobTrend(
      "godseye-platform",
      [
        record(2, 1, { durationMs: 300 }),
        record(1, 2, { durationMs: 100 }),
        record(3, 0, { durationMs: 200 }),
      ],
      NOW,
    );

    expect([trend.builds.map((b) => b.number), trend.medianDurationMs]).toEqual([[1, 2, 3], 200]);
  });

  it("flags a test as flaky only when the same commit later passed in the same job", () => {
    const rankings = testRankings(
      [
        record(1, 5, {
          result: "FAILURE",
          commitSha: SHA_A,
          failedTests: ["a › flaky", "a › broken"],
        }),
        record(2, 4, { commitSha: SHA_A }),
        record(3, 3, { result: "FAILURE", commitSha: SHA_B, failedTests: ["a › broken"] }),
      ],
      NOW,
    );

    expect(rankings.flakyTests.map((t) => t.test).sort()).toEqual(["a › broken", "a › flaky"]);
    expect(rankings.failingTests[0]).toMatchObject({ test: "a › broken", failures: 2 });
  });
});

describe("PlatformBuildHistory", () => {
  let store: Store;
  beforeEach(async () => {
    store = await openStore();
  });
  afterEach(async () => store.close());

  const live = (number: number, patch: Partial<PlatformBuildView> = {}): PlatformBuildView => ({
    number,
    result: "SUCCESS",
    building: false,
    startedAt: new Date(NOW.getTime() - number * HOUR).toISOString(),
    durationMs: 60_000,
    branch: null,
    commitSha: SHA_A,
    url: `${BASE}/job/godseye-platform/${number}/`,
    ...patch,
  });
  const historyFor = (builds: PlatformBuildView[], detailCalls: number[] = []) =>
    new PlatformBuildHistory(
      store,
      new PlatformBuilds({
        mode: "server",
        jobs: ["godseye-platform"],
        source: {
          recentBuilds: async () => builds,
          buildDetail: async (_job, number) => {
            detailCalls.push(number);
            return {
              stages: {
                state: "observed",
                stages: [{ name: "Build", status: "FAILED", startedAt: null, durationMs: 1 }],
              },
              tests: {
                state: "observed",
                passed: 0,
                failed: 1,
                skipped: 0,
                failures: [{ className: "suite", name: "case", message: null }],
              },
            };
          },
        },
      }),
      () => NOW,
      0,
    );

  it("waits for the record interval between two passes", async () => {
    let calls = 0;
    const history = new PlatformBuildHistory(
      store,
      new PlatformBuilds({
        mode: "server",
        source: {
          recentBuilds: async () => {
            calls += 1;
            return [];
          },
        },
      }),
      () => NOW,
    );

    await history.record();
    await history.record();

    expect(calls).toBe(2);
  });

  it("records finished builds once and never a running one", async () => {
    const history = historyFor([
      live(3, { building: true, result: null, durationMs: null }),
      live(2),
      live(1),
    ]);

    const first = await history.record();
    const second = await history.record();

    expect([first, second]).toEqual([2, 0]);
  });

  it("stores the failed stage and tests of a red build", async () => {
    const calls: number[] = [];
    const history = historyFor([live(2), live(1, { result: "FAILURE" })], calls);

    await history.record();
    const rows = await store.db.select().from(schema.platformBuildRecords);

    expect(calls).toEqual([1]);
    expect(rows.find((r) => r.number === 1)).toMatchObject({
      failedStage: "Build",
      failedTests: ["suite › case"],
    });
  });

  it("serves contract-valid insights with the recording start", async () => {
    const history = historyFor([live(2), live(1, { result: "FAILURE" })]);
    await history.record();

    const insights = PlatformBuildInsights.parse(await history.insights(owner));

    expect(insights).toMatchObject({
      state: "observed",
      recordedSince: live(2).startedAt,
      jobs: [{ name: "godseye-platform", successRate7d: 0.5 }],
      failingTests: [{ test: "suite › case", failures: 1 }],
    });
  });

  it("answers not_connected in local mode", async () => {
    const history = new PlatformBuildHistory(
      store,
      new PlatformBuilds({ mode: "local" }),
      () => NOW,
    );

    expect(await history.insights(owner)).toEqual({ state: "not_connected", reason: "LOCAL_MODE" });
  });

  it("prunes records past the retention", async () => {
    const history = historyFor([live(24 * 500)]);
    await history.record();

    await history.prune();

    expect(await store.db.select().from(schema.platformBuildRecords)).toHaveLength(0);
  });
});
