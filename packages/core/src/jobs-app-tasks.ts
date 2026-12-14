import { randomUUID } from "node:crypto";
import {
  APPLICATION_JOB_HANDLER_PREFIX,
  APPLICATION_JOB_HEARTBEAT_GRACE_SECONDS,
  APPLICATION_JOB_MAX_WAIT_SECONDS,
  APPLICATION_JOB_TASK_ERRORS,
  ApplicationJobClaim,
  type ApplicationJobClaimInput,
  ApplicationJobCompletion,
  type ApplicationJobCompletionInput,
  ApplicationJobHandlerName,
  ApplicationJobTask,
} from "@godseye/contracts";
import { DomainError } from "./errors.js";
import type { JobHandler, JobHandlerContext, JobHandlerResult } from "./jobs-state.js";

export const WORKER_UNAVAILABLE_EVIDENCE = "job:worker-unavailable";
export const WORKER_LOST_EVIDENCE = "job:worker-lost";
const HANDLER_UNAVAILABLE: JobHandlerResult = {
  status: "failed",
  evidenceRef: "job:handler-unavailable",
};
const UNAVAILABLE: JobHandlerResult = {
  status: "failed",
  evidenceRef: WORKER_UNAVAILABLE_EVIDENCE,
};
/** Settled tasks and completion messages kept for late worker calls and console diagnostics. */
const RETAINED_TASKS = 500;
const RETAINED_WORKERS = 100;
/** The bridge settles slightly before the engine deadline so its own outcome is the one recorded. */
const SETTLE_MARGIN_MS = 1000;

export interface ApplicationTaskBrokerOptions {
  now?: () => Date;
  /** A claimed task without heartbeat or completion for this long is lost. */
  heartbeatGraceMs?: number;
  /** Upper bound of one claim long-poll. */
  maxWaitMs?: number;
  /** Maps a definition's `timeoutSeconds` to milliseconds; mirrors `JobOptions.timeoutMs`. */
  timeoutMs?: (seconds: number) => number;
}
export interface ApplicationWorkerAnnouncement {
  workerId: string;
  handlers: string[];
  lastSeenAt: string;
}
interface BrokerConfig {
  now: () => Date;
  heartbeatGraceMs: number;
  maxWaitMs: number;
  timeoutMs: (seconds: number) => number;
}
interface TaskRecord {
  task: ApplicationJobTask;
  protectedPolicy: boolean;
  phase: "offered" | "claimed" | "settled";
  settle(result: JobHandlerResult): void;
  detach(): void;
  deadlineTimer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
}
interface ClaimWaiter {
  handlers: ReadonlySet<string>;
  deliver(task: ApplicationJobTask | null): void;
}

const taskNotFound = () =>
  new DomainError(APPLICATION_JOB_TASK_ERRORS.notFound, "Application job task not found", 404);
const lostOutcome = (record: TaskRecord): JobHandlerResult =>
  record.protectedPolicy
    ? { status: "unknown" }
    : { status: "failed", evidenceRef: WORKER_LOST_EVIDENCE };
function boundedDelay(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
    throw new Error(`Invalid application task broker ${label}`);
  return value;
}
function eventFor(context: JobHandlerContext): ApplicationJobTask["event"] {
  const event = context.event;
  if (!event) return undefined;
  return {
    id: event.id,
    type: event.eventType,
    userId: event.userId,
    payload: event.payload,
    occurredAt: event.occurredAt,
  };
}

/**
 * In-memory task broker of one cell (ADR-032). The bridge handler offers each `app.<name>` run as a
 * task, the cell's workers pull it, and Foundation stays the authority: every wait is bounded by the
 * definition deadline, the heartbeat grace and the engine's abort signal.
 */
export class ApplicationTaskBroker {
  /** Bridge handler the engine resolves for `app.<name>` definitions of this cell. */
  readonly handler: JobHandler;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly settledOrder: string[] = [];
  private readonly offered: TaskRecord[] = [];
  private readonly waiters: ClaimWaiter[] = [];
  private readonly workers = new Map<string, ApplicationWorkerAnnouncement>();
  private readonly messages = new Map<string, string>();
  private closed = false;

  constructor(private readonly config: BrokerConfig) {
    this.handler = { execute: (context) => this.execute(context) };
  }

  private async execute(context: JobHandlerContext): Promise<JobHandlerResult> {
    const qualified = context.definition.handler;
    const name = qualified.slice(APPLICATION_JOB_HANDLER_PREFIX.length);
    if (
      !qualified.startsWith(APPLICATION_JOB_HANDLER_PREFIX) ||
      !ApplicationJobHandlerName.safeParse(name).success
    )
      return HANDLER_UNAVAILABLE;
    await context.assertActive();
    if (this.closed || context.signal.aborted) return UNAVAILABLE;
    const budget = this.config.timeoutMs(context.definition.limits.timeoutSeconds);
    const window = Math.max(1, budget - Math.min(SETTLE_MARGIN_MS, Math.floor(budget / 10)));
    const now = this.config.now();
    const task = ApplicationJobTask.parse({
      taskId: randomUUID(),
      handler: name,
      trigger: context.run.trigger,
      attempt: Math.max(1, context.run.attempt),
      effectKey: context.effectKey,
      scheduledFor: context.run.scheduledFor,
      deadline: new Date(now.getTime() + window).toISOString(),
      event: eventFor(context),
    });
    return new Promise<JobHandlerResult>((resolve) => {
      const onAbort = () => this.expire(record);
      const record: TaskRecord = {
        task,
        protectedPolicy: context.definition.effectPolicy === "protected",
        phase: "offered",
        settle: resolve,
        detach: () => context.signal.removeEventListener("abort", onAbort),
      };
      this.tasks.set(task.taskId, record);
      record.deadlineTimer = setTimeout(() => this.expire(record), window);
      context.signal.addEventListener("abort", onAbort, { once: true });
      this.offer(record);
    });
  }

  /** Long-polls for the oldest offered task whose handler the worker announced. */
  async claim(
    input: ApplicationJobClaimInput,
    signal: AbortSignal,
  ): Promise<ApplicationJobTask | null> {
    const data = ApplicationJobClaim.parse(input);
    if (this.closed) return null;
    this.announce(data.workerId, data.handlers);
    const handlers = new Set(data.handlers);
    const index = this.offered.findIndex((record) => handlers.has(record.task.handler));
    const [ready] = index >= 0 ? this.offered.splice(index, 1) : [];
    if (ready) return this.claimRecord(ready);
    if (data.waitSeconds === 0 || signal.aborted) return null;
    return this.waitForTask(
      handlers,
      Math.min(data.waitSeconds * 1000, this.config.maxWaitMs),
      signal,
    );
  }

  /** Keeps a claimed task alive; `cancelled` tells the worker the platform stopped waiting. */
  heartbeat(taskId: string): { cancelled: boolean; deadline: string } {
    const record = this.tasks.get(taskId);
    if (!record || record.phase === "offered") throw taskNotFound();
    if (record.phase === "claimed") this.startGrace(record);
    return { cancelled: record.phase === "settled", deadline: record.task.deadline };
  }

  /** Accepts exactly one completion of a claimed task. */
  complete(taskId: string, completion: ApplicationJobCompletionInput): { accepted: true } {
    const data = ApplicationJobCompletion.parse(completion);
    const record = this.tasks.get(taskId);
    if (!record || record.phase === "offered") throw taskNotFound();
    if (record.phase === "settled")
      throw new DomainError(
        APPLICATION_JOB_TASK_ERRORS.conflict,
        "Application job task is already settled",
        409,
      );
    if (data.message !== undefined) this.remember(taskId, data.message);
    this.finish(
      record,
      data.status === "succeeded"
        ? { status: "succeeded", evidenceRef: `app-job:${taskId}` }
        : { status: "failed", evidenceRef: `app-job:${taskId}:failed` },
    );
    return { accepted: true };
  }

  /** Completion message a worker attached to a task, while it is retained. */
  lastMessage(taskId: string): string | undefined {
    return this.messages.get(taskId);
  }

  /** Handler names each worker announced on its latest claim. */
  announced(): ApplicationWorkerAnnouncement[] {
    return [...this.workers.values()].map((worker) => ({
      ...worker,
      handlers: [...worker.handlers],
    }));
  }

  /** Releases every waiting claim and settles every pending task; leaves no timer behind. */
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter.deliver(null);
    for (const record of [...this.tasks.values()]) this.expire(record);
  }

  private waitForTask(handlers: ReadonlySet<string>, waitMs: number, signal: AbortSignal) {
    return new Promise<ApplicationJobTask | null>((resolve) => {
      const waiter: ClaimWaiter = {
        handlers,
        deliver: (task) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", release);
          resolve(task);
        },
      };
      const release = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        waiter.deliver(null);
      };
      const timer = setTimeout(release, waitMs);
      signal.addEventListener("abort", release, { once: true });
      this.waiters.push(waiter);
    });
  }

  private offer(record: TaskRecord) {
    const index = this.waiters.findIndex((waiter) => waiter.handlers.has(record.task.handler));
    const [waiter] = index >= 0 ? this.waiters.splice(index, 1) : [];
    if (waiter) waiter.deliver(this.claimRecord(record));
    else this.offered.push(record);
  }

  private claimRecord(record: TaskRecord) {
    record.phase = "claimed";
    this.startGrace(record);
    return record.task;
  }

  private startGrace(record: TaskRecord) {
    clearTimeout(record.graceTimer);
    record.graceTimer = setTimeout(() => this.expire(record), this.config.heartbeatGraceMs);
  }

  /** Deadline, abort, lost heartbeat or close: nothing ran if unclaimed, otherwise uncertain. */
  private expire(record: TaskRecord) {
    if (record.phase === "offered") this.finish(record, UNAVAILABLE);
    else if (record.phase === "claimed") this.finish(record, lostOutcome(record));
  }

  private finish(record: TaskRecord, result: JobHandlerResult) {
    if (record.phase === "settled") return;
    record.phase = "settled";
    clearTimeout(record.deadlineTimer);
    clearTimeout(record.graceTimer);
    record.detach();
    const index = this.offered.indexOf(record);
    if (index >= 0) this.offered.splice(index, 1);
    this.settledOrder.push(record.task.taskId);
    while (this.settledOrder.length > RETAINED_TASKS) {
      const evicted = this.settledOrder.shift();
      if (evicted) this.tasks.delete(evicted);
    }
    record.settle(result);
  }

  private remember(taskId: string, message: string) {
    this.messages.set(taskId, message);
    for (const key of this.messages.keys()) {
      if (this.messages.size <= RETAINED_TASKS) break;
      this.messages.delete(key);
    }
  }

  private announce(workerId: string, handlers: string[]) {
    this.workers.delete(workerId);
    this.workers.set(workerId, {
      workerId,
      handlers: [...new Set(handlers)].sort(),
      lastSeenAt: this.config.now().toISOString(),
    });
    for (const key of this.workers.keys()) {
      if (this.workers.size <= RETAINED_WORKERS) break;
      this.workers.delete(key);
    }
  }
}

/** One broker per cell; the control API wires its handler and its worker routes. */
export function createApplicationTaskBroker(options: ApplicationTaskBrokerOptions = {}) {
  return new ApplicationTaskBroker({
    now: options.now ?? (() => new Date()),
    heartbeatGraceMs: boundedDelay(
      options.heartbeatGraceMs ?? APPLICATION_JOB_HEARTBEAT_GRACE_SECONDS * 1000,
      "heartbeat grace",
    ),
    maxWaitMs: boundedDelay(options.maxWaitMs ?? APPLICATION_JOB_MAX_WAIT_SECONDS * 1000, "wait"),
    timeoutMs: options.timeoutMs ?? ((seconds) => seconds * 1000),
  });
}
