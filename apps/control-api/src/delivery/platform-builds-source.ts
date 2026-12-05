import {
  PLATFORM_BUILD_RESULTS,
  type PlatformBuildInfrastructureView,
  type PlatformBuildUnavailableReason,
  type PlatformBuildView,
} from "@godseye/contracts";
import { type PlatformBuildSource, PlatformBuildsError } from "@godseye/core";
import { z } from "zod";
import { readPrivateJson, readPrivateText } from "../private-json.js";
import { JenkinsClient, JenkinsHttpError, type JenkinsRecentBuild } from "./jenkins-client.js";

/** The owner is waiting on a page: an unreachable controller must fail fast, not hang the panel. */
export const PLATFORM_BUILDS_TIMEOUT_MS = 4_000;
const BRANCH_PARAMETER = "BRANCH";

const Path = z.string().min(1).max(512);
/** Private binding file, same shape conventions as the delivery binding's `jenkins` block. */
const Binding = z
  .object({
    baseUrl: z.string().url().max(256),
    user: z.string().min(1).max(64),
    tokenPath: Path,
  })
  .strict();
const Parameters = z.array(
  z.object({ parameters: z.array(z.object({ name: z.string(), value: z.unknown() })).optional() }),
);

const COMMIT_SHA = /^[a-f0-9]{40}$/;
const Revision = z.object({
  lastBuiltRevision: z.object({
    SHA1: z.string(),
    branch: z.array(z.object({ name: z.string() })).optional(),
  }),
});
const BRANCH_NAME = /^[A-Za-z0-9._/-]{1,200}$/;
const REMOTE_PREFIX = /^(refs\/remotes\/origin\/|origin\/|refs\/heads\/)/;

/**
 * Branch of a build: the BRANCH parameter when the job takes one, otherwise the branch the git
 * plugin recorded for the workspace checkout (last revision, remote prefix stripped).
 */
function branchOf(actions: unknown[]): string | null {
  for (const action of actions) {
    const parsed = Parameters.element.safeParse(action);
    const found = parsed.success
      ? parsed.data.parameters?.find((p) => p.name === BRANCH_PARAMETER)
      : undefined;
    if (typeof found?.value === "string" && found.value.length > 0 && found.value.length <= 200)
      return found.value;
  }
  let recorded: string | null = null;
  for (const action of actions) {
    const parsed = Revision.safeParse(action);
    const name = parsed.success ? parsed.data.lastBuiltRevision.branch?.[0]?.name : undefined;
    if (name === undefined) continue;
    const short = name.replace(REMOTE_PREFIX, "");
    if (BRANCH_NAME.test(short)) recorded = short;
  }
  return recorded;
}

/**
 * Commit the git plugin recorded for the build; null unless it is a full lowercase SHA-1. A job
 * that is not lightweight records its pipeline-definition checkout first and the workspace
 * checkout (the source actually tested) last, so the last revision wins.
 */
function commitOf(actions: unknown[]): string | null {
  let found: string | null = null;
  for (const action of actions) {
    const parsed = Revision.safeParse(action);
    if (parsed.success && COMMIT_SHA.test(parsed.data.lastBuiltRevision.SHA1))
      found = parsed.data.lastBuiltRevision.SHA1;
  }
  return found;
}

function classify(error: unknown): PlatformBuildUnavailableReason {
  if (error instanceof JenkinsHttpError) {
    if (error.status === 401 || error.status === 403) return "UNAUTHORIZED";
    if (error.status === 404) return "NOT_FOUND";
    return "ERROR";
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError) return "INVALID";
  if (error instanceof DOMException && error.name === "TimeoutError") return "TIMEOUT";
  if (error instanceof Error && error.name === "TimeoutError") return "TIMEOUT";
  if (error instanceof TypeError) return "UNREACHABLE";
  return "ERROR";
}

/** Read-only adapter from the private Jenkins controller to the platform build list. */
export class JenkinsPlatformBuildSource implements PlatformBuildSource {
  /** Origin of the configured controller; build links must stay on it. */
  readonly origin: string;

  constructor(
    private readonly client: JenkinsClient,
    private readonly baseUrl: string,
    private readonly timeoutMs = PLATFORM_BUILDS_TIMEOUT_MS,
  ) {
    this.origin = new URL(baseUrl).origin;
  }

  async recentBuilds(job: string, limit: number): Promise<PlatformBuildView[]> {
    try {
      const view = await this.client.recentBuilds(job, limit, this.timeoutMs);
      return view.builds.slice(0, limit).map((build) => this.build(job, build));
    } catch (error) {
      if (error instanceof PlatformBuildsError) throw error;
      throw new PlatformBuildsError(classify(error));
    }
  }

  async infrastructure(): Promise<PlatformBuildInfrastructureView> {
    try {
      const [computers, queue] = await Promise.all([
        this.client.agents(this.timeoutMs),
        this.client.queueItems(this.timeoutMs),
      ]);
      const now = Date.now();
      const waits = queue.flatMap((item) =>
        item.inQueueSince === undefined ? [] : [Math.max(0, now - item.inQueueSince)],
      );
      return {
        state: "observed",
        // The built-in node has no executors by design; it is not a build agent.
        agents: computers
          .filter((c) => c.numExecutors > 0 || c.offline)
          .slice(0, 32)
          .map((c) => ({
            name: c.displayName.slice(0, 100),
            online: !c.offline,
            executors: c.numExecutors,
            busy: !c.idle,
            offlineReason:
              c.offline && c.offlineCauseReason ? c.offlineCauseReason.slice(0, 160) : null,
          })),
        queue: {
          length: queue.length,
          stuck: queue.filter((item) => item.stuck).length,
          oldestWaitMs: waits.length ? Math.max(...waits) : null,
        },
      };
    } catch (error) {
      throw error instanceof PlatformBuildsError ? error : new PlatformBuildsError(classify(error));
    }
  }

  private build(job: string, build: JenkinsRecentBuild): PlatformBuildView {
    const result = PLATFORM_BUILD_RESULTS.find((value) => value === build.result) ?? null;
    // A finished build whose result this contract does not know must not be shown as running.
    if (!build.building && build.result !== null && result === null)
      throw new PlatformBuildsError("INVALID");
    return {
      number: build.number,
      result,
      building: build.building,
      startedAt: new Date(build.timestamp).toISOString(),
      durationMs: build.building ? null : build.duration,
      branch: branchOf(build.actions),
      commitSha: commitOf(build.actions),
      url: `${this.baseUrl.replace(/\/+$/, "")}/job/${encodeURIComponent(job)}/${build.number}/`,
    };
  }
}

/**
 * Optional private binding. Without GODSEYE_PLATFORM_JENKINS_BINDING (absolute path to a private
 * JSON file with baseUrl, user and tokenPath) the platform build list stays honestly unconfigured.
 */
export function configuredPlatformBuildSource(
  env: NodeJS.ProcessEnv,
): PlatformBuildSource | undefined {
  if (!env.GODSEYE_PLATFORM_JENKINS_BINDING) return undefined;
  const binding = Binding.parse(readPrivateJson(env.GODSEYE_PLATFORM_JENKINS_BINDING));
  const client = new JenkinsClient({
    baseUrl: binding.baseUrl,
    user: binding.user,
    apiToken: readPrivateText(binding.tokenPath).trim(),
    jobName: "unused-platform-builds-reader",
  });
  return new JenkinsPlatformBuildSource(client, binding.baseUrl);
}
