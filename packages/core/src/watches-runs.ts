import { randomUUID } from "node:crypto";
import { WATCH_LIMITS, type WatchKind, type WatchRunState } from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, desc, eq, inArray, isNull, lte, notInArray } from "drizzle-orm";
import { appendAudit, write } from "./journal.js";
import type { Actor } from "./policy.js";
import type { HandlerResult } from "./watches-handlers.js";
import { notifyRun } from "./watches-notify.js";
import {
  WATCH_DEFAULTS,
  type WatchError,
  type WatchRow,
  type WatchRunRow,
  type WatchState,
  watchFor,
} from "./watches-state.js";

const ACTIVE: WatchRunState[] = ["queued", "running"];

export function newRun(
  watch: WatchRow,
  trigger: "schedule" | "manual" | "event",
  now: Date,
  idempotencyKey: string | null,
): WatchRunRow {
  return {
    id: randomUUID(),
    watchId: watch.id,
    watchRevision: watch.revision,
    trigger,
    state: "queued",
    idempotencyKey,
    queuedAt: now,
    startedAt: null,
    finishedAt: null,
    leaseUntil: null,
    summary: null,
    delta: null,
    costMicros: null,
    agentTaskId: null,
    error: null,
    notified: false,
  };
}
export async function hasActiveRun(db: DatabaseAccess, watchId: string) {
  const rows = await db
    .select({ id: schema.watchRuns.id })
    .from(schema.watchRuns)
    .where(and(eq(schema.watchRuns.watchId, watchId), inArray(schema.watchRuns.state, ACTIVE)));
  return rows.length > 0;
}

/** Queues at most one run per due watch (missed fires coalesce) and advances `next_run_at`. */
export async function scheduleDue(state: WatchState, nextFire: (row: WatchRow) => Date | null) {
  const now = state.now();
  await write(state.store, async (tx) => {
    const due = await tx
      .select()
      .from(schema.watchDefinitions)
      .where(
        and(eq(schema.watchDefinitions.enabled, true), lte(schema.watchDefinitions.nextRunAt, now)),
      );
    for (const watch of due) {
      const firedAt = watch.nextRunAt?.toISOString() ?? now.toISOString();
      if (!(await hasActiveRun(tx, watch.id)))
        await tx
          .insert(schema.watchRuns)
          .values(newRun(watch, "schedule", now, `schedule:${firedAt}`))
          .onConflictDoNothing();
      await tx
        .update(schema.watchDefinitions)
        .set({ nextRunAt: nextFire(watch) })
        .where(eq(schema.watchDefinitions.id, watch.id));
    }
  });
}

/** Event-driven run of a built-in watch (e.g. CVE triage after new P1/P2 findings). */
export async function enqueueEvent(state: WatchState, kind: WatchKind) {
  await write(state.store, async (tx) => {
    const [watch] = await tx
      .select()
      .from(schema.watchDefinitions)
      .where(and(eq(schema.watchDefinitions.key, kind), eq(schema.watchDefinitions.builtin, true)));
    if (!watch?.enabled || (await hasActiveRun(tx, watch.id))) return;
    await tx.insert(schema.watchRuns).values(newRun(watch, "event", state.now(), null));
  });
}

/** Deterministic runs whose lease expired are failed, never re-executed (side effects unknown). */
export async function recoverExpired(state: WatchState) {
  const now = state.now();
  await write(state.store, async (tx) => {
    await tx
      .update(schema.watchRuns)
      .set({ state: "failed", error: "INTERNAL", finishedAt: now, leaseUntil: null })
      .where(
        and(
          eq(schema.watchRuns.state, "running"),
          isNull(schema.watchRuns.agentTaskId),
          lte(schema.watchRuns.leaseUntil, now),
        ),
      );
  });
}

export interface RunPatch {
  state: Extract<WatchRunState, "succeeded" | "failed" | "skipped" | "cancelled">;
  error?: WatchError | null;
  summary?: string | null;
  delta?: WatchRunRow["delta"];
  costMicros?: number | null;
}
/** Settles one run if it is still active; returns false when another path already settled it. */
export async function finishRun(
  state: WatchState,
  runId: string,
  patch: RunPatch,
  watchState?: Record<string, unknown>,
) {
  return write(state.store, async (tx) => {
    const [run] = await tx.select().from(schema.watchRuns).where(eq(schema.watchRuns.id, runId));
    if (!run || !ACTIVE.includes(run.state)) return false;
    await tx
      .update(schema.watchRuns)
      .set({
        state: patch.state,
        error: patch.error ?? null,
        summary: patch.summary ?? null,
        delta: patch.delta ?? null,
        costMicros: patch.costMicros ?? run.costMicros,
        finishedAt: state.now(),
        leaseUntil: null,
      })
      .where(eq(schema.watchRuns.id, runId));
    const watch = await watchFor(tx, run.watchId);
    const { pending: _pending, ...kept } = watchState ?? watch.state;
    await tx
      .update(schema.watchDefinitions)
      .set({ state: kept })
      .where(eq(schema.watchDefinitions.id, run.watchId));
    await pruneRuns(tx, run.watchId, state.now());
    return true;
  });
}

/** Stores a successful result, then notifies on delta and records whether anything was sent. */
export async function succeedRun(state: WatchState, run: WatchRunRow, result: HandlerResult) {
  const settled = await finishRun(
    state,
    run.id,
    {
      state: "succeeded",
      summary: result.summary,
      delta: { ...result.delta, items: result.delta.items.slice(0, WATCH_LIMITS.deltaItems) },
      costMicros: result.costMicros,
    },
    result.state,
  );
  if (!settled) return;
  const watch = await watchFor(state.store.db, run.watchId);
  if (await notifyRun(state, watch, run.id, result))
    await state.store.db
      .update(schema.watchRuns)
      .set({ notified: true })
      .where(eq(schema.watchRuns.id, run.id));
}

/**
 * Keeps the newest runs per watch; active runs are never pruned. Runs that cost something and
 * still fall in the rolling budget window are kept too, so `spent30d` never undercounts: their
 * number is bounded by the monthly budget and the minimum schedule interval.
 */
export async function pruneRuns(tx: DatabaseAccess, watchId: string, now: Date) {
  const windowStart = now.getTime() - WATCH_DEFAULTS.windowMs;
  const stale = await tx
    .select({
      id: schema.watchRuns.id,
      costMicros: schema.watchRuns.costMicros,
      queuedAt: schema.watchRuns.queuedAt,
    })
    .from(schema.watchRuns)
    .where(and(eq(schema.watchRuns.watchId, watchId), notInArray(schema.watchRuns.state, ACTIVE)))
    .orderBy(desc(schema.watchRuns.queuedAt), desc(schema.watchRuns.id))
    .offset(WATCH_LIMITS.runsRetainedPerWatch);
  const prunable = stale.filter(
    (row) => !(Number(row.costMicros ?? 0) > 0 && row.queuedAt.getTime() >= windowStart),
  );
  if (prunable.length)
    await tx.delete(schema.watchRuns).where(
      inArray(
        schema.watchRuns.id,
        prunable.map((row) => row.id),
      ),
    );
}

/** Kill switch: every queued or running watch run is cancelled; agent tasks stop separately. */
export async function cancelActiveRuns(state: WatchState, actor: Actor) {
  return write(state.store, async (tx) => {
    const rows = await tx
      .update(schema.watchRuns)
      .set({ state: "cancelled", error: "PAUSED", finishedAt: state.now(), leaseUntil: null })
      .where(inArray(schema.watchRuns.state, ACTIVE))
      .returning();
    if (rows.length)
      await appendAudit(tx, actor, null, "watch.runs.cancelled", `${rows.length} watch runs`);
    return rows.length;
  });
}
