import {
  FOUNDATION_DEFAULTS,
  type PlatformBuildTriggerView,
  TriggerPlatformBuild,
} from "@godseye/contracts";
import { type DatabaseAccess, type Store, schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { DomainError, parseInput } from "./errors.js";
import { appendAudit, fingerprint, write } from "./journal.js";
import type { PlatformBuilds } from "./platform-builds.js";
import { type Actor, assertOwner } from "./policy.js";

/** The one platform job that takes a branch; the released job always follows main. */
export const PLATFORM_CANDIDATE_JOB = "godseye-platform-candidate";
const DEFAULT_CANDIDATE_BRANCH = "develop";
const KEY = /^[A-Za-z0-9._:-]{16,128}$/;
/** A submission still pending after this long was interrupted; the same key may then retry. */
const PENDING_STALE_MS = 2 * 60 * 1000;

type TriggerRow = typeof schema.platformBuildTriggers.$inferSelect;
const view = (row: TriggerRow): PlatformBuildTriggerView => ({
  job: row.job,
  branch: row.branch,
  requestedAt: row.requestedAt.toISOString(),
});

/**
 * Owner starts of the platform jobs. Each start needs a recent passkey session, is idempotent by
 * key (a retry returns the first outcome, never a second build) and is written to the audit chain.
 */
export class PlatformBuildTriggers {
  constructor(
    private readonly store: Store,
    private readonly builds: PlatformBuilds,
    private readonly now: () => Date = () => new Date(),
    private readonly approvalMs: number = FOUNDATION_DEFAULTS.approvalMs,
  ) {}

  async trigger(
    actor: Actor,
    job: string,
    input: unknown,
    key: string,
  ): Promise<PlatformBuildTriggerView> {
    this.assertFresh(actor);
    if (!KEY.test(key))
      throw new DomainError("INVALID_IDEMPOTENCY_KEY", "A valid idempotency key is required", 400);
    if (!this.builds.jobs.includes(job))
      throw new DomainError("NOT_FOUND", "Unknown platform build job", 404);
    const starter = this.builds.starter;
    if (!starter)
      throw new DomainError(
        "CAPABILITY_UNAVAILABLE",
        "No Jenkins identity may start platform builds",
        503,
      );
    const branch = this.branchFor(job, parseInput(TriggerPlatformBuild, input).branch);
    const digest = fingerprint({ job, branch });
    const claimed = await this.claim(actor, key, digest, job, branch);
    if (claimed.state === "accepted") return view(claimed);
    try {
      await starter.start(job, branch);
    } catch {
      await this.settle(actor, key, "failed", `Jenkins refused to start ${job}`);
      throw new DomainError("JENKINS_REFUSED", "Jenkins did not accept the build request", 502);
    }
    const accepted = await this.settle(
      actor,
      key,
      "accepted",
      `Started Jenkins job ${job}${branch ? ` on branch ${branch}` : ""}`,
    );
    return view(accepted);
  }

  private assertFresh(actor: Actor) {
    assertOwner(actor);
    const authenticated = actor.authenticatedAt ? Date.parse(actor.authenticatedAt) : Number.NaN;
    const age = this.now().getTime() - authenticated;
    if (!actor.sessionId || !Number.isFinite(age) || age < 0 || age > this.approvalMs)
      throw new DomainError(
        "STEP_UP_REQUIRED",
        "A recent verified owner passkey session is required",
        403,
      );
  }

  private branchFor(job: string, branch: string | undefined): string | null {
    if (job === PLATFORM_CANDIDATE_JOB) return branch ?? DEFAULT_CANDIDATE_BRANCH;
    if (branch !== undefined)
      throw new DomainError("INVALID_INPUT", "Only the candidate job takes a branch", 422);
    return null;
  }

  /** Reserves the key; an accepted request is replayed, a pending one is still in flight. */
  private claim(actor: Actor, key: string, digest: string, job: string, branch: string | null) {
    return write(this.store, async (tx) => {
      const existing = await this.row(tx, key);
      if (existing && existing.fingerprint !== digest)
        throw new DomainError(
          "IDEMPOTENCY_CONFLICT",
          "This key identifies a different request",
          409,
        );
      if (existing?.state === "accepted") return existing;
      const age = existing ? this.now().getTime() - existing.requestedAt.getTime() : 0;
      if (existing?.state === "pending" && age < PENDING_STALE_MS)
        throw new DomainError("IN_PROGRESS", "This build request is still being submitted", 409);
      const values = {
        key,
        fingerprint: digest,
        job,
        branch,
        state: "pending" as const,
        actorId: actor.id,
        requestedAt: this.now(),
        settledAt: null,
      };
      if (existing)
        await tx
          .update(schema.platformBuildTriggers)
          .set(values)
          .where(eq(schema.platformBuildTriggers.key, key));
      else await tx.insert(schema.platformBuildTriggers).values(values);
      return { ...values, state: "pending" as const };
    });
  }

  private settle(actor: Actor, key: string, state: "accepted" | "failed", summary: string) {
    return write(this.store, async (tx) => {
      const [row] = await tx
        .update(schema.platformBuildTriggers)
        .set({ state, settledAt: this.now() })
        .where(eq(schema.platformBuildTriggers.key, key))
        .returning();
      if (!row) throw new DomainError("NOT_FOUND", "Build request disappeared", 500);
      await appendAudit(
        tx,
        actor,
        null,
        state === "accepted" ? "jenkins.build.started" : "jenkins.build.refused",
        summary,
      );
      return row;
    });
  }

  private async row(tx: DatabaseAccess, key: string) {
    const [row] = await tx
      .select()
      .from(schema.platformBuildTriggers)
      .where(eq(schema.platformBuildTriggers.key, key));
    return row;
  }
}
