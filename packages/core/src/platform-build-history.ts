import {
  PLATFORM_BUILD_RESULTS,
  type PlatformBuildDetailView,
  type PlatformBuildInsightsView,
  type PlatformBuildView,
} from "@godseye/contracts";
import { type Store, schema } from "@godseye/store";
import { and, desc, eq, inArray, lt, min } from "drizzle-orm";
import { DomainError } from "./errors.js";
import {
  jobTrend,
  PLATFORM_TREND_WINDOW_MS,
  type PlatformBuildRecord,
  testRankings,
} from "./platform-build-trends.js";
import type { PlatformBuilds } from "./platform-builds.js";
import { type Actor, assertOwner } from "./policy.js";

/** Red builds whose stages and tests are fetched per recording pass; the rest wait a pass. */
const DETAIL_BUDGET = 4;
/** Stored builds read per job to compute trends (covers 30 days at several builds a day). */
const TREND_READ_LIMIT = 300;
/** Records older than this are pruned. */
export const PLATFORM_BUILD_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;
const TEST_NAME_LIMIT = 601;
/** Minimum spacing of recording passes; the observability loop itself ticks every 30 s. */
export const PLATFORM_BUILD_RECORD_INTERVAL_MS = 2 * 60 * 1000;

type FinishedBuild = PlatformBuildView & { result: NonNullable<PlatformBuildView["result"]> };
const finished = (build: PlatformBuildView): build is FinishedBuild =>
  !build.building && build.result !== null;
const isRed = (build: FinishedBuild) => build.result === "FAILURE" || build.result === "UNSTABLE";

function failedStage(detail: PlatformBuildDetailView | null): string | null {
  if (detail?.stages.state !== "observed") return null;
  const stage = detail.stages.stages.find((s) => s.status === "FAILED" || s.status === "UNSTABLE");
  return stage?.name ?? null;
}

function failedTests(detail: PlatformBuildDetailView | null): string[] {
  if (detail?.tests.state !== "observed") return [];
  return detail.tests.failures.map((f) =>
    (f.className ? `${f.className} › ${f.name}` : f.name).slice(0, TEST_NAME_LIMIT),
  );
}

/**
 * Durable summary of finished platform builds. The recorder writes each build once; insights are
 * computed from what was recorded, never from a guess about builds Jenkins already discarded.
 */
export class PlatformBuildHistory {
  private lastRecordAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly store: Store,
    private readonly builds: PlatformBuilds,
    private readonly now: () => Date = () => new Date(),
    private readonly recordIntervalMs = PLATFORM_BUILD_RECORD_INTERVAL_MS,
  ) {}

  /**
   * Records newly finished builds; returns how many were stored. Unreadable Jenkins stores none.
   * Passes closer than the record interval are skipped: Jenkins lists eight builds per job, far
   * more than finish between two passes.
   */
  async record(): Promise<number> {
    if (!this.builds.configured) return 0;
    const clock = this.now().getTime();
    if (clock - this.lastRecordAt < this.recordIntervalMs) return 0;
    this.lastRecordAt = clock;
    const view = await this.builds.observeSystem();
    if (view.state !== "connected") return 0;
    let budget = DETAIL_BUDGET;
    let stored = 0;
    for (const job of view.jobs) {
      if (job.state !== "observed") continue;
      const candidates = job.builds.filter(finished);
      if (candidates.length === 0) continue;
      const known = await this.store.db
        .select({ number: schema.platformBuildRecords.number })
        .from(schema.platformBuildRecords)
        .where(
          and(
            eq(schema.platformBuildRecords.job, job.name),
            inArray(
              schema.platformBuildRecords.number,
              candidates.map((b) => b.number),
            ),
          ),
        );
      const seen = new Set(known.map((row) => row.number));
      for (const build of candidates) {
        if (seen.has(build.number)) continue;
        let detail: PlatformBuildDetailView | null = null;
        if (isRed(build)) {
          if (budget === 0) continue;
          budget -= 1;
          detail = await this.builds.detailSystem(job.name, build.number);
        }
        stored += await this.insert(job.name, build, detail);
      }
    }
    return stored;
  }

  private async insert(job: string, build: FinishedBuild, detail: PlatformBuildDetailView | null) {
    const rows = await this.store.db
      .insert(schema.platformBuildRecords)
      .values({
        job,
        number: build.number,
        result: build.result,
        startedAt: new Date(build.startedAt),
        durationMs: build.durationMs ?? 0,
        branch: build.branch,
        commitSha: build.commitSha,
        failedStage: failedStage(detail),
        failedTests: failedTests(detail),
        recordedAt: this.now(),
      })
      .onConflictDoNothing()
      .returning();
    return rows.length;
  }

  /** Drops records past the retention window. */
  async prune(): Promise<void> {
    const cutoff = new Date(this.now().getTime() - PLATFORM_BUILD_RETENTION_MS);
    await this.store.db
      .delete(schema.platformBuildRecords)
      .where(lt(schema.platformBuildRecords.startedAt, cutoff));
  }

  /** Owner-only trends and test rankings over the recorded history. */
  async insights(actor: Actor): Promise<PlatformBuildInsightsView> {
    assertOwner(actor);
    if (!this.builds.configured)
      return {
        state: "not_connected",
        reason: this.builds.mode === "server" ? "NOT_CONFIGURED" : "LOCAL_MODE",
      };
    const now = this.now();
    const records = (await Promise.all(this.builds.jobs.map((job) => this.recent(job)))).flat();
    const [first] = await this.store.db
      .select({ since: min(schema.platformBuildRecords.startedAt) })
      .from(schema.platformBuildRecords);
    const rankings = testRankings(
      records.filter((r) => r.startedAt.getTime() >= now.getTime() - PLATFORM_TREND_WINDOW_MS),
      now,
    );
    return {
      state: "observed",
      computedAt: now.toISOString(),
      recordedSince: first?.since ? new Date(first.since).toISOString() : null,
      jobs: this.builds.jobs.map((job) => jobTrend(job, records, now)),
      ...rankings,
    };
  }

  private async recent(job: string): Promise<PlatformBuildRecord[]> {
    const rows = await this.store.db
      .select()
      .from(schema.platformBuildRecords)
      .where(eq(schema.platformBuildRecords.job, job))
      .orderBy(desc(schema.platformBuildRecords.startedAt))
      .limit(TREND_READ_LIMIT);
    return rows.map((row) => {
      const result = PLATFORM_BUILD_RESULTS.find((value) => value === row.result);
      if (!result) throw new DomainError("CORRUPT_RECORD", "Stored build result is unknown", 500);
      return {
        job: row.job,
        number: row.number,
        result,
        startedAt: row.startedAt,
        durationMs: row.durationMs,
        commitSha: row.commitSha,
        failedStage: row.failedStage,
        failedTests: row.failedTests,
      };
    });
  }
}
