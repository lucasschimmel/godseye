import {
  PLATFORM_STAGE_STATUSES,
  PLATFORM_TEST_FAILURE_LIMIT,
  PLATFORM_TEST_MESSAGE_LIMIT,
  type PlatformBuildStagesView,
  type PlatformBuildTestsView,
} from "@godseye/contracts";
import type { PlatformBuildStarter } from "@godseye/core";
import type { JenkinsClient, JenkinsStage, JenkinsTestReport } from "./jenkins-client.js";
import { classifyJenkinsError } from "./platform-build-errors.js";

/** JUnit case statuses that count as a failed test. */
const FAILED_CASE = new Set(["FAILED", "REGRESSION"]);
const BRANCH_PARAMETER = "BRANCH";
/** A start is a single POST; it may wait a little longer than a page read. */
const START_TIMEOUT_MS = 10_000;

/** Maps `wfapi/describe` stages; an unknown status makes the whole answer INVALID. */
export function mapStages(stages: readonly JenkinsStage[]): PlatformBuildStagesView {
  const mapped = stages.slice(0, 64).map((stage) => {
    const status = PLATFORM_STAGE_STATUSES.find((value) => value === stage.status);
    if (!status) throw new TypeError(`Unknown stage status ${stage.status}`);
    return {
      name: stage.name.slice(0, 200) || "(sans nom)",
      status,
      startedAt: stage.startTimeMillis > 0 ? new Date(stage.startTimeMillis).toISOString() : null,
      durationMs: stage.durationMillis,
    };
  });
  return { state: "observed", stages: mapped };
}

/** First line of an assertion message: enough to recognise it, small enough for a panel. */
function headline(message: string | null | undefined): string | null {
  const text = message?.trim();
  if (!text) return null;
  const firstLines = text.split(/\r?\n/).slice(0, 3).join("\n");
  return firstLines.slice(0, PLATFORM_TEST_MESSAGE_LIMIT);
}

/** Maps a JUnit report to counts plus the first failed cases. */
export function mapTests(report: JenkinsTestReport): PlatformBuildTestsView {
  const failures = report.suites
    .flatMap((suite) => suite.cases)
    .filter((testCase) => FAILED_CASE.has(testCase.status))
    .slice(0, PLATFORM_TEST_FAILURE_LIMIT)
    .map((testCase) => ({
      className: (testCase.className ?? "").slice(0, 300),
      name: testCase.name.slice(0, 300) || "(sans nom)",
      message: headline(testCase.errorDetails),
    }));
  return {
    state: "observed",
    passed: report.passCount,
    failed: report.failCount,
    skipped: report.skipCount,
    failures,
  };
}

/** Reads stages and tests of one build independently: one missing part never hides the other. */
export async function readBuildDetail(
  client: JenkinsClient,
  job: string,
  number: number,
  timeoutMs: number,
): Promise<{ stages: PlatformBuildStagesView; tests: PlatformBuildTestsView }> {
  const [stages, tests] = await Promise.all([
    client
      .stages(job, number, timeoutMs)
      .then(mapStages)
      .catch(
        (error): PlatformBuildStagesView => ({
          state: "unavailable",
          reason: classifyJenkinsError(error),
        }),
      ),
    client
      .testReport(job, number, timeoutMs)
      .then(mapTests)
      .catch((error): PlatformBuildTestsView => {
        const reason = classifyJenkinsError(error);
        // Jenkins answers 404 for a build that published no JUnit report.
        return reason === "NOT_FOUND" ? { state: "none" } : { state: "unavailable", reason };
      }),
  ]);
  return { stages, tests };
}

/** Starts platform jobs with the separate build-capable identity. */
export class JenkinsPlatformBuildStarter implements PlatformBuildStarter {
  constructor(private readonly client: JenkinsClient) {}

  async start(job: string, branch: string | null): Promise<void> {
    await this.client.start(job, branch ? { [BRANCH_PARAMETER]: branch } : {}, START_TIMEOUT_MS);
  }
}
