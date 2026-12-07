import type { CreateExecutionPlanInput } from "@godseye/contracts";
import { type DatabaseAccess, type Store, schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { DomainError } from "./errors.js";
import { foundationState } from "./foundation-data.js";
import { nextCronFire } from "./jobs-cron.js";
import type { Actor } from "./policy.js";
import {
  createWatch,
  runWatchNow,
  updateWatch,
  watchOverview,
  watchRuns,
} from "./watches-admin.js";
import { seedBuiltins } from "./watches-builtins.js";
import { cancelActiveRuns, recoverExpired, scheduleDue } from "./watches-runs.js";
import { workQueued } from "./watches-scheduler.js";
import {
  profileFromStore,
  taskOutcomeFromStore,
  WATCH_DEFAULTS,
  type WatchOptions,
  type WatchRow,
  type WatchState,
  watchFor,
  watchView,
} from "./watches-state.js";

export { BUILTIN_WATCHES, HERMES_BUDGET } from "./watches-builtins.js";
export { boundedPrompt, digestDelta } from "./watches-hermes.js";
export type {
  WatchAgents,
  WatchNotifier,
  WatchOptions,
  WatchProfile,
  WatchTaskOutcome,
} from "./watches-state.js";
export { WATCH_DEFAULTS } from "./watches-state.js";

/**
 * Watch engine (ADR-023): owner-authorized standing definitions for recurring passive work.
 * The scheduler only decides *when*: deterministic handlers call the knowledge plane, Hermes
 * watches launch ordinary delegated agent tasks through Foundation as `watch-worker`. Missed fires
 * coalesce into one run, one run is active per watch, expired leases fail without re-execution,
 * and notifications go out on change only.
 */
export class WatchEngine {
  private readonly state: WatchState;
  private seeded: Promise<void> | null = null;
  private ticking: Promise<void> | null = null;
  constructor(store: Store, options: WatchOptions) {
    this.state = {
      store,
      now: options.now,
      request: foundationState(store, { now: options.now }),
      knowledge: options.knowledge,
      agents: options.agents,
      notifications: options.notifications ?? (() => undefined),
      controls: options.controls,
      inventoryCollectors: options.inventoryCollectors ?? [],
      profiles: options.profiles ?? profileFromStore,
      taskOutcome: options.taskOutcome ?? taskOutcomeFromStore,
      leaseMs: options.leaseMs ?? WATCH_DEFAULTS.leaseMs,
      maxAgentRunMs: options.maxAgentRunMs ?? WATCH_DEFAULTS.maxAgentRunMs,
    };
  }
  /** Idempotent; retried on the next call when it fails. */
  seedBuiltins() {
    this.seeded ??= seedBuiltins(this.state).catch((error: unknown) => {
      this.seeded = null;
      throw error;
    });
    return this.seeded;
  }
  async overview(actor: Actor) {
    await this.seedBuiltins();
    return watchOverview(this.state, actor);
  }
  async create(actor: Actor, input: unknown, key: string) {
    await this.seedBuiltins();
    return createWatch(this.state, actor, input, key);
  }
  update(actor: Actor, id: string, input: unknown, key: string) {
    return updateWatch(this.state, actor, id, input, key);
  }
  runNow(actor: Actor, id: string, input: unknown, key: string) {
    return runWatchNow(this.state, actor, id, input, key);
  }
  runs(actor: Actor, id: string, query: unknown) {
    return watchRuns(this.state, actor, id, query);
  }
  /** Kill switch hook: cancels every queued or running watch run. */
  cancelActive(actor: Actor) {
    return cancelActiveRuns(this.state, actor);
  }
  /** Read-only grounding source: every watch with its last run (no owner actor needed). */
  async watchesSystem() {
    await this.seedBuiltins();
    const db = this.state.store.db;
    const rows = await db.select().from(schema.watchDefinitions);
    return Promise.all(rows.map((row) => watchView(db, row, this.state.now())));
  }
  /** One pass; concurrent calls in this process share the pass in flight. */
  tick() {
    this.ticking ??= this.pass().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }
  private async pass() {
    await this.seedBuiltins();
    await recoverExpired(this.state);
    await scheduleDue(this.state, (row) => this.nextFire(row));
    await workQueued(this.state);
  }
  private nextFire(row: WatchRow) {
    return row.schedule ? nextCronFire(row.schedule, this.state.now()) : null;
  }

  /** Foundation delegation for agent tasks launched by a running watch run (`watch-worker`). */
  async delegatedAuthority(
    tx: DatabaseAccess,
    plan: CreateExecutionPlanInput,
    phase: "create" | "enqueue" | "approval",
    actor?: Actor,
  ) {
    if (plan.command.kind !== "agent.run") return false;
    const [run] = await tx
      .select()
      .from(schema.watchRuns)
      .where(eq(schema.watchRuns.agentTaskId, plan.command.inputRef));
    if (!run) return false;
    if (phase !== "approval" && (actor?.kind !== "service" || actor.id !== "watch-worker"))
      throw new DomainError("FORBIDDEN", "Watch admission requires the watch worker", 403);
    const watch = await watchFor(tx, run.watchId);
    if (
      run.state !== "running" ||
      watch.executor !== "hermes" ||
      plan.command.profileId !== watch.profileId ||
      plan.maxCostMicros > watch.perRunMicros
    )
      throw new DomainError("FENCED", "Watch task differs from its standing definition", 409);
    await this.state.controls.assertRunning(tx);
    return true;
  }
}

export async function runWatchScheduler(
  engine: WatchEngine,
  options: { signal: AbortSignal; idleMs?: number },
) {
  const idleMs = options.idleMs ?? WATCH_DEFAULTS.schedulerMs;
  if (!Number.isSafeInteger(idleMs) || idleMs < 1)
    throw new Error("Invalid watch scheduler policy");
  while (!options.signal.aborted) {
    await engine.tick();
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, idleMs);
      options.signal.addEventListener("abort", done, { once: true });
      if (options.signal.aborted) done();
    });
  }
}
