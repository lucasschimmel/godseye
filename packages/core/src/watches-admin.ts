import { randomUUID } from "node:crypto";
import {
  CreateWatch,
  RunWatch,
  UpdateWatch,
  WATCH_LIMITS,
  type WatchOverviewView,
  WatchRunQuery,
} from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, asc, desc, eq, inArray, lt, or } from "drizzle-orm";
import { z } from "zod";
import { readControls } from "./agent-controls.js";
import { DomainError, parseInput } from "./errors.js";
import { assertFresh, recordRequest, requestFor } from "./foundation-data.js";
import { nextCronFire, parseCron } from "./jobs-cron.js";
import { appendAudit, write } from "./journal.js";
import { type Actor, assertOwner } from "./policy.js";
import {
  runFor,
  runView,
  WATCH_DEFAULTS,
  type WatchRow,
  type WatchState,
  watchFor,
  watchView,
} from "./watches-state.js";

const ACTIVE = ["queued", "running"] as const;

export async function watchOverview(state: WatchState, actor: Actor): Promise<WatchOverviewView> {
  assertOwner(actor);
  const db = state.store.db;
  const now = state.now();
  const rows = await db
    .select()
    .from(schema.watchDefinitions)
    .orderBy(desc(schema.watchDefinitions.builtin), asc(schema.watchDefinitions.createdAt));
  const running = await db
    .select()
    .from(schema.watchRuns)
    .where(inArray(schema.watchRuns.state, [...ACTIVE]))
    .orderBy(asc(schema.watchRuns.queuedAt));
  return {
    controls: await readControls(db),
    watches: await Promise.all(rows.map((row) => watchView(db, row, now))),
    running: running.map(runView),
  };
}

async function assertProfile(state: WatchState, db: DatabaseAccess, profileId: string) {
  const profile = await state.profiles(db, profileId);
  if (!profile) throw new DomainError("NOT_FOUND", "Agent profile not found", 404);
  if (profile.paused) throw new DomainError("PROFILE_PAUSED", "Agent profile is paused", 409);
  return profile;
}
/**
 * Rejects schedules firing more often than `WATCH_LIMITS.minScheduleIntervalMinutes`. Checks every
 * gap between the minutes of one day, plus the wrap to the next day (conservative: assumes the
 * schedule may fire on consecutive days).
 */
function assertScheduleInterval(schedule: string) {
  const cron = parseCron(schedule);
  const fires = [...cron.hour.values]
    .flatMap((hour) => [...cron.minute.values].map((minute) => hour * 60 + minute))
    .sort((a, b) => a - b);
  const first = fires[0];
  if (first === undefined) return;
  const gaps = fires.slice(1).map((fire, i) => fire - (fires[i] ?? fire));
  gaps.push(first + 24 * 60 - (fires.at(-1) ?? first));
  if (Math.min(...gaps) < WATCH_LIMITS.minScheduleIntervalMinutes)
    throw new DomainError(
      "SCHEDULE_TOO_FREQUENT",
      `A watch fires at most every ${WATCH_LIMITS.minScheduleIntervalMinutes} minutes`,
      422,
    );
}
function nextFire(schedule: string | null, enabled: boolean, now: Date) {
  if (!schedule) return null;
  assertScheduleInterval(schedule);
  return enabled ? nextCronFire(schedule, now) : null;
}
/** Slug derived from the name, suffixed to stay unique; matches the key CHECK constraint. */
function customKey(name: string) {
  const slug = name
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `custom:${slug || "veille"}-${randomUUID().slice(0, 8)}`;
}

export async function createWatch(state: WatchState, actor: Actor, raw: unknown, key: string) {
  assertFresh(actor, state.request);
  const input = parseInput(CreateWatch, raw);
  return write(state.store, async (tx) => {
    const kind = "watch.create";
    const receipt = await requestFor(tx, actor, key, kind, input);
    if (receipt.existing)
      return watchView(tx, await watchFor(tx, receipt.existing.resourceId), state.now());
    const count = await tx.select({ id: schema.watchDefinitions.id }).from(schema.watchDefinitions);
    if (count.length >= WATCH_LIMITS.watches)
      throw new DomainError("WATCH_LIMIT", `At most ${WATCH_LIMITS.watches} watches`, 409);
    await assertProfile(state, tx, input.profileId);
    if (input.projectId) {
      const [project] = await tx
        .select({ id: schema.projects.id })
        .from(schema.projects)
        .where(eq(schema.projects.id, input.projectId));
      if (!project) throw new DomainError("NOT_FOUND", "Project not found", 404);
    }
    const now = state.now();
    const row: WatchRow = {
      id: randomUUID(),
      key: customKey(input.name),
      kind: "custom-research",
      executor: "hermes",
      builtin: false,
      name: input.name,
      description: input.description,
      enabled: true,
      schedule: input.schedule,
      projectId: input.projectId,
      profileId: input.profileId,
      config: input.config,
      perRunMicros: input.budget.perRunMicros,
      monthlyMicros: input.budget.monthlyMicros,
      notify: input.notify,
      state: {},
      nextRunAt: nextFire(input.schedule, true, now),
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    await tx.insert(schema.watchDefinitions).values(row);
    await recordRequest(tx, state.request, key, receipt.digest, row.id, kind);
    await appendAudit(tx, actor, row.projectId, "watch.created", `Created custom watch ${row.id}`);
    return watchView(tx, row, now);
  });
}

type UpdateInput = z.infer<typeof UpdateWatch>;
/** Enabling a Hermes watch, changing its profile or raising a budget needs owner step-up. */
function sensitive(row: WatchRow, input: UpdateInput) {
  const enabling = input.enabled === true && !row.enabled && row.executor === "hermes";
  const profile = input.profileId !== undefined && input.profileId !== row.profileId;
  const raise =
    !!input.budget &&
    (input.budget.perRunMicros > row.perRunMicros ||
      input.budget.monthlyMicros > row.monthlyMicros);
  return enabling || profile || raise;
}
function applyUpdate(row: WatchRow, input: UpdateInput, now: Date): WatchRow {
  const enabled = input.enabled ?? row.enabled;
  const profileId = input.profileId === undefined ? row.profileId : input.profileId;
  const schedule = input.schedule === undefined ? row.schedule : input.schedule;
  if (row.executor === "hermes" && enabled && !profileId)
    throw new DomainError("PROFILE_REQUIRED", "A Hermes watch needs an agent profile", 422);
  if (input.config && row.kind !== "custom-research")
    throw new DomainError("INVALID_INPUT", "Only custom watches take a configuration", 422);
  if (row.executor === "deterministic" && input.profileId)
    throw new DomainError("INVALID_INPUT", "Deterministic watches take no profile", 422);
  const rescheduled = input.schedule !== undefined || input.enabled !== undefined;
  return {
    ...row,
    enabled,
    profileId,
    schedule,
    config: input.config ?? row.config,
    perRunMicros: input.budget?.perRunMicros ?? row.perRunMicros,
    monthlyMicros: input.budget?.monthlyMicros ?? row.monthlyMicros,
    notify: input.notify ?? row.notify,
    nextRunAt: rescheduled ? nextFire(schedule, enabled, now) : row.nextRunAt,
    revision: row.revision + 1,
    updatedAt: now,
  };
}

export async function updateWatch(
  state: WatchState,
  actor: Actor,
  id: string,
  raw: unknown,
  key: string,
) {
  assertOwner(actor);
  const input = parseInput(UpdateWatch, raw);
  return write(state.store, async (tx) => {
    const kind = "watch.update";
    const receipt = await requestFor(tx, actor, key, kind, { id, input });
    if (receipt.existing) return watchView(tx, await watchFor(tx, id), state.now());
    const row = await watchFor(tx, id);
    if (row.revision !== input.expectedRevision)
      throw new DomainError("REVISION_CONFLICT", "Watch changed", 409);
    if (sensitive(row, input)) assertFresh(actor, state.request);
    const next = applyUpdate(row, input, state.now());
    if (next.profileId && next.profileId !== row.profileId)
      await assertProfile(state, tx, next.profileId);
    const { id: _id, createdAt: _created, ...changes } = next;
    await tx.update(schema.watchDefinitions).set(changes).where(eq(schema.watchDefinitions.id, id));
    await recordRequest(tx, state.request, key, receipt.digest, id, kind);
    await appendAudit(
      tx,
      actor,
      row.projectId,
      "watch.updated",
      `Watch ${row.key} revision ${next.revision} (${next.enabled ? "enabled" : "disabled"})`,
    );
    return watchView(tx, next, state.now());
  });
}

/** Queues one manual run; a second request while one is queued or running is refused. */
export async function runWatchNow(
  state: WatchState,
  actor: Actor,
  id: string,
  raw: unknown,
  key: string,
) {
  assertOwner(actor);
  const input = parseInput(RunWatch, raw);
  await state.controls.assertRunning();
  return write(state.store, async (tx) => {
    const kind = "watch.run";
    const receipt = await requestFor(tx, actor, key, kind, { id, input });
    if (receipt.existing) return runView(await runFor(tx, receipt.existing.resourceId));
    const row = await watchFor(tx, id);
    if (row.revision !== input.expectedRevision)
      throw new DomainError("REVISION_CONFLICT", "Watch changed", 409);
    if (row.executor === "hermes" && !row.profileId)
      throw new DomainError("PROFILE_REQUIRED", "A Hermes watch needs an agent profile", 422);
    const active = await tx
      .select({ id: schema.watchRuns.id })
      .from(schema.watchRuns)
      .where(and(eq(schema.watchRuns.watchId, id), inArray(schema.watchRuns.state, [...ACTIVE])));
    if (active.length) throw new DomainError("WATCH_BUSY", "A run is already active", 409);
    const run = {
      id: randomUUID(),
      watchId: id,
      watchRevision: row.revision,
      trigger: "manual" as const,
      state: "queued" as const,
      idempotencyKey: key,
      queuedAt: state.now(),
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
    await tx.insert(schema.watchRuns).values(run);
    await recordRequest(tx, state.request, key, receipt.digest, run.id, kind);
    await appendAudit(tx, actor, row.projectId, "watch.run.queued", `Manual run of ${row.key}`);
    return runView(run);
  });
}

const Cursor = z.object({ at: z.string().datetime(), id: z.string().uuid() }).strict();
function decodeCursor(value: string | undefined) {
  if (!value) return null;
  try {
    return Cursor.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    throw new DomainError("INVALID_INPUT", "Invalid watch run cursor", 400);
  }
}

/** Newest-first keyset page of one watch's runs. */
export async function watchRuns(state: WatchState, actor: Actor, id: string, raw: unknown) {
  assertOwner(actor);
  const query = parseInput(WatchRunQuery, raw);
  await watchFor(state.store.db, id);
  const after = decodeCursor(query.cursor);
  const at = after ? new Date(after.at) : null;
  const rows = await state.store.db
    .select()
    .from(schema.watchRuns)
    .where(
      and(
        eq(schema.watchRuns.watchId, id),
        after && at
          ? or(
              lt(schema.watchRuns.queuedAt, at),
              and(eq(schema.watchRuns.queuedAt, at), lt(schema.watchRuns.id, after.id)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(schema.watchRuns.queuedAt), desc(schema.watchRuns.id))
    .limit(WATCH_DEFAULTS.pageSize + 1);
  const page = rows.slice(0, WATCH_DEFAULTS.pageSize);
  const last = page.at(-1);
  return {
    runs: page.map(runView),
    nextCursor:
      rows.length > WATCH_DEFAULTS.pageSize && last
        ? Buffer.from(
            JSON.stringify({ at: last.queuedAt.toISOString(), id: last.id }),
            "utf8",
          ).toString("base64url")
        : null,
  };
}
