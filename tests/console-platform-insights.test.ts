import type {
  PlatformBuildDetailView,
  PlatformBuildInsightsView,
  PlatformTrendPointView,
} from "@godseye/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BuildDetailBody } from "../apps/console/src/components/platform-build-detail";
import { PlatformBuildInsightsBody } from "../apps/console/src/components/platform-build-insights-panel";
import {
  durationBars,
  formatRate,
  keyedStages,
  testsSummary,
} from "../apps/console/src/lib/platform-insights";

const point = (
  number: number,
  patch: Partial<PlatformTrendPointView> = {},
): PlatformTrendPointView => ({
  number,
  result: "SUCCESS",
  startedAt: "2026-12-10T10:00:00.000Z",
  durationMs: 60_000,
  failedStage: null,
  ...patch,
});
const detail = (patch: Partial<PlatformBuildDetailView> = {}): PlatformBuildDetailView => ({
  job: "godseye-platform",
  number: 9,
  stages: { state: "observed", stages: [] },
  tests: { state: "none" },
  ...patch,
});
const renderDetail = (data: PlatformBuildDetailView) =>
  renderToStaticMarkup(createElement(BuildDetailBody, { data }));
const renderInsights = (data: PlatformBuildInsightsView) =>
  renderToStaticMarkup(createElement(PlatformBuildInsightsBody, { data }));

describe("platform insight helpers", () => {
  it("shows a missing rate as a dash, never as 0 %", () => {
    expect([formatRate(null), formatRate(0.925)]).toEqual(["—", "93 %"]);
  });

  it("scales bars to the longest build and keeps a visible stub for an instant one", () => {
    const { bars } = durationBars(
      [point(1, { durationMs: 0 }), point(2, { durationMs: 100 })],
      100,
      50,
    );

    expect(bars.map((bar) => bar.height)).toEqual([2, 50]);
  });

  it("names the failed stage in the bar label", () => {
    const { bars } = durationBars([point(4, { result: "FAILURE", failedStage: "Build" })], 100, 50);

    expect(bars[0]?.label).toBe("#4 · Échec · 1 min 00 s · étape Build");
  });

  it("keys repeated stage names by occurrence", () => {
    const stage = { name: "Test", status: "SUCCESS", startedAt: null, durationMs: 1 } as const;

    expect(keyedStages([stage, stage]).map((row) => row.key)).toEqual(["Test#1", "Test#2"]);
  });

  it("summarises test counts in French", () => {
    expect(
      testsSummary({ state: "observed", passed: 120, failed: 2, skipped: 1, failures: [] }),
    ).toBe("120 réussis · 2 en échec · 1 ignoré");
  });
});

describe("build drill-down", () => {
  it("explains a missing stage plugin instead of showing an empty pipeline", () => {
    const html = renderDetail(detail({ stages: { state: "unavailable", reason: "NOT_FOUND" } }));

    expect(html).toContain("pipeline-rest-api");
  });

  it("lists failed tests with their message and says how many were left out", () => {
    const html = renderDetail(
      detail({
        tests: {
          state: "observed",
          passed: 3,
          failed: 30,
          skipped: 0,
          failures: [{ className: "tests/a.test.ts", name: "breaks", message: "expected 1" }],
        },
      }),
    );

    expect([
      html.includes("tests/a.test.ts › breaks"),
      html.includes("expected 1"),
      html.includes("et 29 autre(s)"),
    ]).toEqual([true, true, true]);
  });
});

describe("build trends panel", () => {
  const observed = (builds: PlatformTrendPointView[]): PlatformBuildInsightsView => ({
    state: "observed",
    computedAt: "2026-12-10T12:00:00.000Z",
    recordedSince: builds.length ? "2026-12-01T00:00:00.000Z" : null,
    jobs: [
      {
        name: "godseye-platform",
        builds,
        successRate7d: builds.length ? 0.5 : null,
        successRate30d: null,
        medianDurationMs: null,
        meanTimeToRecoveryMs: null,
      },
    ],
    flakyTests: [],
    failingTests: [{ test: "suite › case", failures: 3, lastFailedAt: "2026-12-09T08:00:00.000Z" }],
  });

  it("says the history is still empty rather than drawing an empty chart", () => {
    const html = renderInsights(observed([]));

    expect([html.includes("Aucun build enregistré"), html.includes("<svg")]).toEqual([true, false]);
  });

  it("draws one labelled bar per recorded build with an accessible table", () => {
    const html = renderInsights(observed([point(1), point(2, { result: "FAILURE" })]));

    expect([
      (html.match(/class="insight-bar /g) ?? []).length,
      html.includes("<caption>Builds enregistrés"),
      html.includes("50 %"),
    ]).toEqual([2, true, true]);
  });

  it("lists the most failing tests", () => {
    const html = renderInsights(observed([point(1)]));

    expect(html).toContain("suite › case");
  });

  it("states a local console is not connected", () => {
    const html = renderInsights({ state: "not_connected", reason: "LOCAL_MODE" });

    expect(html).toContain("Non raccordé");
  });
});
