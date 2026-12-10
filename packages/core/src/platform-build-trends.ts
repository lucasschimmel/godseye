import {
  PLATFORM_TEST_RANKING_LIMIT,
  PLATFORM_TREND_LIMIT,
  type PlatformBuildView,
  type PlatformJobTrendView,
  type PlatformTestRankingView,
} from "@godseye/contracts";

/** One finished build as the recorder stored it. */
export interface PlatformBuildRecord {
  job: string;
  number: number;
  result: NonNullable<PlatformBuildView["result"]>;
  startedAt: Date;
  durationMs: number;
  commitSha: string | null;
  failedStage: string | null;
  failedTests: readonly string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Successful builds whose duration feeds the median. */
const MEDIAN_SAMPLE = 20;
/** Window of the flaky and most-failing rankings and of the recovery time. */
export const PLATFORM_TREND_WINDOW_MS = 30 * DAY_MS;

const red = (result: PlatformBuildRecord["result"]) =>
  result === "FAILURE" || result === "UNSTABLE";
/** Aborted and not-built runs say nothing about the code; they are left out of every rate. */
const decisive = (result: PlatformBuildRecord["result"]) => result === "SUCCESS" || red(result);
const finishedAt = (record: PlatformBuildRecord) => record.startedAt.getTime() + record.durationMs;

function successRate(records: readonly PlatformBuildRecord[], since: number): number | null {
  const window = records.filter((r) => r.startedAt.getTime() >= since && decisive(r.result));
  if (window.length === 0) return null;
  return window.filter((r) => r.result === "SUCCESS").length / window.length;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2
      ? (sorted[middle] ?? 0)
      : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
  return Math.round(value);
}

/**
 * Mean time from the first red build of a streak to the end of the green build that closed it,
 * counting only recoveries that finished inside the window. An open streak is not a recovery.
 */
function meanTimeToRecovery(ascending: readonly PlatformBuildRecord[], since: number) {
  let streakStart: number | null = null;
  const recoveries: number[] = [];
  for (const record of ascending) {
    if (red(record.result)) streakStart ??= record.startedAt.getTime();
    else if (record.result === "SUCCESS" && streakStart !== null) {
      const end = finishedAt(record);
      if (end >= since) recoveries.push(end - streakStart);
      streakStart = null;
    }
  }
  if (recoveries.length === 0) return null;
  return Math.round(recoveries.reduce((sum, value) => sum + value, 0) / recoveries.length);
}

/** Trend of one job from its stored builds (any order). */
export function jobTrend(
  name: string,
  records: readonly PlatformBuildRecord[],
  now: Date,
): PlatformJobTrendView {
  const ascending = [...records]
    .filter((r) => r.job === name)
    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.number - b.number);
  const clock = now.getTime();
  const greens = ascending.filter((r) => r.result === "SUCCESS").slice(-MEDIAN_SAMPLE);
  return {
    name,
    builds: ascending.slice(-PLATFORM_TREND_LIMIT).map((r) => ({
      number: r.number,
      result: r.result,
      startedAt: r.startedAt.toISOString(),
      durationMs: r.durationMs,
      failedStage: r.failedStage,
    })),
    successRate7d: successRate(ascending, clock - 7 * DAY_MS),
    successRate30d: successRate(ascending, clock - PLATFORM_TREND_WINDOW_MS),
    medianDurationMs: median(greens.map((r) => r.durationMs)),
    meanTimeToRecoveryMs: meanTimeToRecovery(ascending, clock - PLATFORM_TREND_WINDOW_MS),
  };
}

function ranking(
  counts: Map<string, { failures: number; last: number }>,
): PlatformTestRankingView[] {
  return [...counts.entries()]
    .sort(([a, x], [b, y]) => y.failures - x.failures || y.last - x.last || a.localeCompare(b))
    .slice(0, PLATFORM_TEST_RANKING_LIMIT)
    .map(([test, value]) => ({
      test,
      failures: value.failures,
      lastFailedAt: new Date(value.last).toISOString(),
    }));
}

function count(target: Map<string, { failures: number; last: number }>, test: string, at: number) {
  const entry = target.get(test) ?? { failures: 0, last: 0 };
  entry.failures += 1;
  entry.last = Math.max(entry.last, at);
  target.set(test, entry);
}

/**
 * Test rankings over the window. A failure is flaky when a later build of the same job on the
 * same commit succeeded: the code did not change, the outcome did.
 */
export function testRankings(records: readonly PlatformBuildRecord[], now: Date) {
  const since = now.getTime() - PLATFORM_TREND_WINDOW_MS;
  const recent = records.filter((r) => r.startedAt.getTime() >= since);
  const lastGreen = new Map<string, number>();
  for (const r of recent)
    if (r.result === "SUCCESS" && r.commitSha) {
      const key = `${r.job}\n${r.commitSha}`;
      lastGreen.set(key, Math.max(lastGreen.get(key) ?? 0, r.startedAt.getTime()));
    }
  const failing = new Map<string, { failures: number; last: number }>();
  const flaky = new Map<string, { failures: number; last: number }>();
  for (const r of recent) {
    const at = r.startedAt.getTime();
    const green = r.commitSha ? lastGreen.get(`${r.job}\n${r.commitSha}`) : undefined;
    for (const test of new Set(r.failedTests)) {
      count(failing, test, at);
      if (green !== undefined && green > at) count(flaky, test, at);
    }
  }
  return { failingTests: ranking(failing), flakyTests: ranking(flaky) };
}
