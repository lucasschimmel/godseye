import { randomUUID } from "node:crypto";
import { schema } from "@godseye/store";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { DomainError } from "./errors.js";
import { write } from "./journal.js";
import { DETERMINISTIC_HANDLERS, failureCode, type HandlerContext } from "./watches-handlers.js";
import { HERMES_HANDLERS } from "./watches-hermes.js";
import { enqueueEvent, finishRun, succeedRun } from "./watches-runs.js";
import {
  spent30d,
  type WatchError,
  type WatchProfile,
  type WatchRow,
  type WatchRunRow,
  type WatchState,
  watchActor,
  watchFor,
} from "./watches-state.js";

interface Claim {
  watch: WatchRow;
  run: WatchRunRow;
  profile: WatchProfile | null;
}
type Gate = { skip: WatchError; state: "skipped" | "failed" } | null;

/** Kill switch, profile and rolling 30-day budget, checked under the write lock at claim time. */
async function gate(
  state: WatchState,
  tx: Parameters<Parameters<typeof write>[1]>[0],
  watch: WatchRow,
): Promise<{ gate: Gate; profile: WatchProfile | null }> {
  try {
    await state.controls.assertRunning(tx);
  } catch (error) {
    if (error instanceof DomainError && error.code === "AGENTS_PAUSED")
      return { gate: { skip: "PAUSED", state: "skipped" }, profile: null };
    throw error;
  }
  const spent = await spent30d(tx, watch.id, state.now());
  if (watch.executor === "deterministic")
    return {
      gate: spent > watch.monthlyMicros ? { skip: "BUDGET_EXHAUSTED", state: "skipped" } : null,
      profile: null,
    };
  const profile = watch.profileId ? await state.profiles(tx, watch.profileId) : null;
  if (!profile || profile.paused)
    return { gate: { skip: "AGENT_UNAVAILABLE", state: "failed" }, profile };
  const cost = profile.maxCostMicros;
  if (cost > watch.perRunMicros || spent + cost > watch.monthlyMicros)
    return { gate: { skip: "BUDGET_EXHAUSTED", state: "skipped" }, profile };
  return { gate: null, profile };
}

/** Claims the oldest queued run with a lease; refused runs are settled as skipped or failed. */
async function claimNext(state: WatchState): Promise<Claim | null | "settled"> {
  return write(state.store, async (tx) => {
    const [run] = await tx
      .select()
      .from(schema.watchRuns)
      .where(eq(schema.watchRuns.state, "queued"))
      .orderBy(asc(schema.watchRuns.queuedAt), asc(schema.watchRuns.id))
      .limit(1);
    if (!run) return null;
    const watch = await watchFor(tx, run.watchId);
    const now = state.now();
    const { gate: refused, profile } = await gate(state, tx, watch);
    if (refused) {
      await tx
        .update(schema.watchRuns)
        .set({ state: refused.state, error: refused.skip, startedAt: now, finishedAt: now })
        .where(eq(schema.watchRuns.id, run.id));
      return "settled";
    }
    const claimed = {
      state: "running" as const,
      startedAt: now,
      leaseUntil: new Date(now.getTime() + state.leaseMs),
      agentTaskId: watch.executor === "hermes" ? randomUUID() : null,
    };
    await tx.update(schema.watchRuns).set(claimed).where(eq(schema.watchRuns.id, run.id));
    return { watch, run: { ...run, ...claimed }, profile };
  });
}

async function fail(state: WatchState, run: WatchRunRow, error: WatchError, cost?: number | null) {
  await finishRun(state, run.id, { state: "failed", error, costMicros: cost ?? null });
}

async function executeDeterministic(state: WatchState, context: HandlerContext) {
  const handler = DETERMINISTIC_HANDLERS[context.watch.kind];
  if (!handler) return fail(state, context.run, "INTERNAL");
  let result: Awaited<ReturnType<typeof handler>>;
  try {
    result = await handler(context);
  } catch (error) {
    return fail(state, context.run, failureCode(error));
  }
  await succeedRun(state, context.run, result);
  for (const kind of result.triggers ?? []) await enqueueEvent(state, kind);
}

/** Prepares the bounded prompt and launches a delegated Hermes task; settlement happens on poll. */
async function launchHermes(state: WatchState, context: HandlerContext, profile: WatchProfile) {
  const handler = HERMES_HANDLERS[context.watch.kind];
  const agents = state.agents();
  const taskId = context.run.agentTaskId;
  if (!handler || !taskId) return fail(state, context.run, "INTERNAL");
  if (!agents) return fail(state, context.run, "AGENT_UNAVAILABLE");
  let prepared: Awaited<ReturnType<typeof handler.prepare>>;
  try {
    prepared = await handler.prepare(context);
  } catch (error) {
    return fail(state, context.run, failureCode(error));
  }
  if ("result" in prepared) return succeedRun(state, context.run, prepared.result);
  await write(state.store, async (tx) => {
    const watch = await watchFor(tx, context.watch.id);
    await tx
      .update(schema.watchDefinitions)
      .set({ state: { ...watch.state, pending: { runId: context.run.id, ...prepared.pending } } })
      .where(eq(schema.watchDefinitions.id, watch.id));
  });
  try {
    await agents.launchDelegated(
      watchActor(profile.projectId),
      { profileId: profile.id, expectedRevision: profile.revision, input: prepared.input },
      `watch-agent:${taskId}`,
      { taskId, authorize: (tx) => assertLaunchable(state, tx, context.run.id, taskId) },
    );
  } catch (error) {
    if (!(error instanceof DomainError)) return; // Outcome unknown: the poll observes the task.
    if (error.code === "AGENTS_PAUSED")
      return finishRun(state, context.run.id, { state: "skipped", error: "PAUSED" });
    return fail(
      state,
      context.run,
      error.code === "CAPABILITY_UNAVAILABLE" ? "AGENT_UNAVAILABLE" : "AGENT_FAILED",
    );
  }
}

/** Revalidated by the agent engine under its write lock before the task row is committed. */
export async function assertLaunchable(
  state: WatchState,
  tx: Parameters<Parameters<typeof write>[1]>[0],
  runId: string,
  taskId: string,
) {
  await state.controls.assertRunning(tx);
  const [run] = await tx.select().from(schema.watchRuns).where(eq(schema.watchRuns.id, runId));
  if (run?.state !== "running" || run.agentTaskId !== taskId)
    throw new DomainError("FENCED", "Watch run binding changed", 409);
}

/** Settles Hermes runs whose task reached a final state; never blocks the tick on a task. */
async function pollAgentRuns(state: WatchState) {
  const runs = await state.store.db
    .select()
    .from(schema.watchRuns)
    .where(and(eq(schema.watchRuns.state, "running"), isNotNull(schema.watchRuns.agentTaskId)));
  for (const run of runs) await pollOne(state, run);
}
async function pollOne(state: WatchState, run: WatchRunRow) {
  const taskId = run.agentTaskId;
  if (!taskId) return;
  const now = state.now().getTime();
  const outcome = await state.taskOutcome(state.store.db, taskId);
  if (!outcome) {
    if ((run.leaseUntil?.getTime() ?? 0) <= now) await fail(state, run, "AGENT_FAILED");
    return;
  }
  const cost = outcome.chargedMicros;
  if (outcome.state === "succeeded") return settleAgent(state, run, outcome.output ?? "", cost);
  if (outcome.state === "failed" || outcome.state === "cancelled")
    return fail(state, run, "AGENT_FAILED", cost);
  if ((run.startedAt?.getTime() ?? now) + state.maxAgentRunMs > now) return;
  await fail(state, run, "TIMED_OUT", cost);
  await stopQuietly(state, taskId);
}
async function stopQuietly(state: WatchState, taskId: string) {
  try {
    await state.agents()?.stopDelegated?.(taskId);
  } catch (error) {
    // The agent engine keeps the task on its own timeout and reconcile path.
    if (!(error instanceof Error)) throw error;
  }
}
async function settleAgent(
  state: WatchState,
  run: WatchRunRow,
  output: string,
  cost: number | null,
) {
  const watch = await watchFor(state.store.db, run.watchId);
  const handler = HERMES_HANDLERS[watch.kind];
  if (!handler) return fail(state, run, "INTERNAL", cost);
  const pending = (watch.state.pending ?? {}) as Record<string, unknown>;
  try {
    const result = await handler.settle({ state, watch, run }, output, pending);
    await succeedRun(state, run, { ...result, costMicros: cost ?? 0 });
  } catch (error) {
    await fail(state, run, failureCode(error), cost);
  }
}

/** One scheduler pass: recovery and scheduling happen before, polling and claims after. */
export async function workQueued(state: WatchState) {
  await pollAgentRuns(state);
  for (let claimed = 0; claimed < 64; claimed += 1) {
    const claim = await claimNext(state);
    if (!claim) return;
    if (claim === "settled") continue;
    const context = { state, watch: claim.watch, run: claim.run };
    if (claim.watch.executor === "deterministic") await executeDeterministic(state, context);
    else if (claim.profile) await launchHermes(state, context, claim.profile);
    else await fail(state, claim.run, "AGENT_UNAVAILABLE");
  }
}
