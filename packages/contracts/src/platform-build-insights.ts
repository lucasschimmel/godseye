import { z } from "zod";
import { PLATFORM_BUILD_RESULTS, PLATFORM_BUILD_UNAVAILABLE_REASONS } from "./platform-builds.js";

const Moment = z.string().datetime();

/** Stage statuses reported by the pipeline REST API (`wfapi/describe`). */
export const PLATFORM_STAGE_STATUSES = [
  "SUCCESS",
  "FAILED",
  "UNSTABLE",
  "ABORTED",
  "IN_PROGRESS",
  "PAUSED_PENDING_INPUT",
  "NOT_EXECUTED",
] as const;
/** Failed test cases reported per build; the total stays exact even when the list is cut. */
export const PLATFORM_TEST_FAILURE_LIMIT = 25;
/** Longest failure message kept per test case. */
export const PLATFORM_TEST_MESSAGE_LIMIT = 2_000;

export const PlatformBuildStage = z.object({
  name: z.string().min(1).max(200),
  status: z.enum(PLATFORM_STAGE_STATUSES),
  /** Null when the stage never started. */
  startedAt: Moment.nullable(),
  durationMs: z.number().int().nonnegative(),
});
/**
 * Stages of one pipeline build. NOT_FOUND here usually means the controller lacks the
 * pipeline REST API plugin; it is stated, never rendered as a pipeline without stages.
 */
export const PlatformBuildStages = z.discriminatedUnion("state", [
  z.object({ state: z.literal("observed"), stages: z.array(PlatformBuildStage).max(64) }),
  z.object({ state: z.literal("unavailable"), reason: z.enum(PLATFORM_BUILD_UNAVAILABLE_REASONS) }),
]);

export const PlatformTestFailure = z.object({
  className: z.string().max(300),
  name: z.string().min(1).max(300),
  /** First line(s) of the assertion message; null when JUnit recorded none. */
  message: z.string().max(PLATFORM_TEST_MESSAGE_LIMIT).nullable(),
});
/** JUnit results of one build; `none` is a build that published no test report. */
export const PlatformBuildTests = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("observed"),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    failures: z.array(PlatformTestFailure).max(PLATFORM_TEST_FAILURE_LIMIT),
  }),
  z.object({ state: z.literal("none") }),
  z.object({ state: z.literal("unavailable"), reason: z.enum(PLATFORM_BUILD_UNAVAILABLE_REASONS) }),
]);

/** Owner-only drill-down of one platform build: where it failed and which tests broke. */
export const PlatformBuildDetail = z.object({
  job: z.string().min(1).max(100),
  number: z.number().int().positive(),
  stages: PlatformBuildStages,
  tests: PlatformBuildTests,
});

/** Finished builds kept per job in the trend series. */
export const PLATFORM_TREND_LIMIT = 60;
/** Tests listed in the flaky and most-failing rankings. */
export const PLATFORM_TEST_RANKING_LIMIT = 10;

export const PlatformTrendPoint = z.object({
  number: z.number().int().positive(),
  result: z.enum(PLATFORM_BUILD_RESULTS),
  startedAt: Moment,
  durationMs: z.number().int().nonnegative(),
  /** First failed stage the recorder saw; null for green builds or when stages were unreadable. */
  failedStage: z.string().max(200).nullable(),
});
/** Share of SUCCESS among finished builds of a window; null when the window has no build. */
const Rate = z.number().min(0).max(1).nullable();
export const PlatformJobTrend = z.object({
  name: z.string().min(1).max(100),
  /** Oldest first, so charts read left to right. */
  builds: z.array(PlatformTrendPoint).max(PLATFORM_TREND_LIMIT),
  successRate7d: Rate,
  successRate30d: Rate,
  /** Median duration of the last 20 successful builds; null without any. */
  medianDurationMs: z.number().int().nonnegative().nullable(),
  /** Mean time from a first red build to the next green one over 30 days; null without recovery. */
  meanTimeToRecoveryMs: z.number().int().nonnegative().nullable(),
});
export const PlatformTestRanking = z.object({
  /** `className › name`, as JUnit reported it. */
  test: z.string().min(1).max(601),
  failures: z.number().int().positive(),
  lastFailedAt: Moment,
});
/**
 * Trends computed from the control plane's own build history (Jenkins keeps only a short
 * retention). `recordedSince` is null until the recorder has stored a first build.
 */
export const PlatformBuildInsights = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("not_connected"),
    reason: z.enum(["LOCAL_MODE", "NOT_CONFIGURED"]),
  }),
  z.object({
    state: z.literal("observed"),
    computedAt: Moment,
    recordedSince: Moment.nullable(),
    jobs: z.array(PlatformJobTrend).max(8),
    /** Tests that failed on a commit that later passed in the same job (30 days). */
    flakyTests: z.array(PlatformTestRanking).max(PLATFORM_TEST_RANKING_LIMIT),
    /** Tests with the most failures over 30 days. */
    failingTests: z.array(PlatformTestRanking).max(PLATFORM_TEST_RANKING_LIMIT),
  }),
]);

/** Branch names the candidate job accepts; anything else is refused before Jenkins sees it. */
export const PLATFORM_BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;
/** Owner request to start a platform job; only the candidate job takes a branch. */
export const TriggerPlatformBuild = z
  .object({
    branch: z
      .string()
      .regex(PLATFORM_BRANCH_PATTERN)
      .refine((value) => !value.includes(".."), "Branch must not contain '..'")
      .optional(),
  })
  .strict();
/** Accepted start request. Jenkins queues it; the build list shows it once it starts. */
export const PlatformBuildTrigger = z.object({
  job: z.string().min(1).max(100),
  branch: z.string().max(200).nullable(),
  requestedAt: Moment,
});

export type TriggerPlatformBuildInput = z.infer<typeof TriggerPlatformBuild>;
export type PlatformBuildTriggerView = z.infer<typeof PlatformBuildTrigger>;
export type PlatformBuildStageView = z.infer<typeof PlatformBuildStage>;
export type PlatformBuildStagesView = z.infer<typeof PlatformBuildStages>;
export type PlatformBuildTestsView = z.infer<typeof PlatformBuildTests>;
export type PlatformBuildDetailView = z.infer<typeof PlatformBuildDetail>;
export type PlatformTrendPointView = z.infer<typeof PlatformTrendPoint>;
export type PlatformJobTrendView = z.infer<typeof PlatformJobTrend>;
export type PlatformTestRankingView = z.infer<typeof PlatformTestRanking>;
export type PlatformBuildInsightsView = z.infer<typeof PlatformBuildInsights>;
