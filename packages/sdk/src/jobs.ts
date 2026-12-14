import type { ApplicationScopeInput } from "@godseye/app-backend/contracts";
import {
  JOB_MAX_HANDLERS,
  JOB_MAX_WAIT_SECONDS,
  JOB_MESSAGE_LIMIT,
  JOB_WORKER_PATHS,
  JobClaimResultSchema,
  type JobCompletion,
  JobCompletionResultSchema,
  JobHandlerName,
  JobHeartbeatResultSchema,
  type JobTask,
  JobWorkerId,
} from "./job-protocol.js";
import {
  type ApplicationTransport,
  applicationTransport,
  GodseyeHttpError,
  jsonRequest,
} from "./transport.js";

export type { JobTask } from "./job-protocol.js";

/** Per-task context handed to a job handler. */
export interface JobTaskContext {
  /** Aborted when the platform cancels the task, the task is lost, or the worker stops. */
  signal: AbortSignal;
  /** Stable across attempts of one run: use it as the idempotency key of external effects. */
  effectKey: string;
  attempt: number;
}
/** Application job handler: resolve to succeed, throw to fail the attempt. */
export type JobHandlerFn = (task: JobTask, context: JobTaskContext) => Promise<void>;

export interface JobWorkerOptions {
  /** Exact application origin, e.g. `https://app.example.com`. */
  baseUrl: string;
  scope: ApplicationScopeInput;
  /** Cell worker token (`GODSEYE_JOBS_TOKEN`); sent only as a bearer credential. */
  token: string;
  /** Handlers keyed by name; a definition targets one with `handler: "app.<name>"`. */
  handlers: Record<string, JobHandlerFn>;
  workerId?: string;
  /** Independent claim slots, 1-16 (default 4). */
  concurrency?: number;
  /** Claim long-poll duration, 1-25 seconds (default 20). */
  waitSeconds?: number;
  fetch?: typeof globalThis.fetch;
  /** Receives every claim/heartbeat/completion failure; defaults to a short `console.error`. */
  onError?: (error: Error) => void;
}
export interface JobWorker {
  start(): void;
  /** Aborts in-flight long-polls and handlers, then resolves once every slot has finished. */
  stop(): Promise<void>;
  readonly running: boolean;
}
export type JobWorkerOperation = "claim" | "heartbeat" | "complete";

/** Failure reported through `onError`; `fatal` means the worker stopped itself (401/403). */
export class JobWorkerError extends Error {
  constructor(
    public readonly operation: JobWorkerOperation,
    public readonly fatal: boolean,
    cause: unknown,
  ) {
    super(`Job worker ${operation} failed${fatal ? "; worker stopped" : ""}: ${describe(cause)}`, {
      cause,
    });
    this.name = "JobWorkerError";
  }
}

const HEARTBEAT_INTERVAL_MS = 10_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 16;
const DEFAULT_WAIT_SECONDS = 20;

function describe(error: unknown) {
  return error instanceof Error ? error.message : "non-error value thrown";
}
const isHttpStatus = (error: unknown, ...statuses: number[]) =>
  error instanceof GodseyeHttpError && statuses.includes(error.status);
const isFatal = (error: unknown) => isHttpStatus(error, 401, 403);
/** 404/409: the platform no longer knows this task (cancelled, lost or already completed). */
const isTaskGone = (error: unknown) => isHttpStatus(error, 404, 409);

/** Exponential backoff 1 s → 30 s with ±20 % jitter, clamped to the bounds. */
export function jobBackoffMs(failures: number, random: () => number = Math.random) {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.max(0, failures - 1));
  const jittered = base * (0.8 + 0.4 * random());
  return Math.round(Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, jittered)));
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (signal.aborted) finish();
    else signal.addEventListener("abort", finish, { once: true });
  });
}

/** Handler failure message: no stack, the token redacted, at most 500 UTF-16 units. */
function failureMessage(error: unknown, token: string) {
  const raw = error instanceof Error ? error.message : "Handler threw a non-error value";
  let message = raw.split(token).join("[redacted]").slice(0, JOB_MESSAGE_LIMIT);
  // Do not end on a lone high surrogate after truncation.
  if (/[\uD800-\uDBFF]$/.test(message)) message = message.slice(0, -1);
  return message;
}

function resolveOptions(options: JobWorkerOptions) {
  const names = Object.keys(options.handlers);
  if (names.length < 1 || names.length > JOB_MAX_HANDLERS)
    throw new Error(`Job worker needs 1-${JOB_MAX_HANDLERS} handlers`);
  for (const name of names) {
    if (!JobHandlerName.safeParse(name).success)
      throw new Error(`Invalid job handler name "${name}"; use /^[a-z][a-z0-9.-]{0,59}$/`);
    if (typeof options.handlers[name] !== "function")
      throw new Error(`Job handler "${name}" must be a function`);
  }
  if (typeof options.token !== "string" || !/^[\x21-\x7E]{16,512}$/.test(options.token))
    throw new Error("Job worker token is missing or malformed");
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY)
    throw new Error(`Job worker concurrency must be an integer 1-${MAX_CONCURRENCY}`);
  const waitSeconds = options.waitSeconds ?? DEFAULT_WAIT_SECONDS;
  if (!Number.isInteger(waitSeconds) || waitSeconds < 1 || waitSeconds > JOB_MAX_WAIT_SECONDS)
    throw new Error(`Job worker waitSeconds must be an integer 1-${JOB_MAX_WAIT_SECONDS}`);
  const workerId = options.workerId ?? `worker-${globalThis.crypto.randomUUID()}`;
  if (!JobWorkerId.safeParse(workerId).success)
    throw new Error("Job worker id must match /^[A-Za-z0-9_.-]{1,64}$/");
  return { names, concurrency, waitSeconds, workerId };
}

class JobWorkerLoop implements JobWorker {
  private readonly transport: ApplicationTransport;
  private readonly settings: ReturnType<typeof resolveOptions>;
  private controller: AbortController | undefined;
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly options: JobWorkerOptions) {
    this.settings = resolveOptions(options);
    this.transport = applicationTransport({
      baseUrl: options.baseUrl,
      scope: options.scope,
      fetch: options.fetch,
      headers: { Authorization: `Bearer ${options.token}` },
    });
  }

  get running() {
    return this.controller !== undefined && !this.controller.signal.aborted;
  }

  start() {
    if (this.running) return;
    const controller = new AbortController();
    this.controller = controller;
    for (let slot = 0; slot < this.settings.concurrency; slot += 1) {
      const run = this.runSlot(controller);
      this.pending.add(run);
      void run.finally(() => this.pending.delete(run));
    }
  }

  async stop() {
    this.controller?.abort();
    await Promise.all([...this.pending]);
  }

  private report(error: JobWorkerError) {
    if (this.options.onError) this.options.onError(error);
    else console.error(`[godseye] ${error.message}`);
  }

  private halt(operation: JobWorkerOperation, error: unknown, controller: AbortController) {
    if (controller.signal.aborted) return;
    controller.abort();
    this.report(new JobWorkerError(operation, true, error));
  }

  /** One claim slot; never rejects: every failure is reported, then backed off or fatal. */
  private async runSlot(controller: AbortController) {
    const { signal } = controller;
    let failures = 0;
    while (!signal.aborted) {
      let operation: JobWorkerOperation = "claim";
      try {
        const task = await this.claim(signal);
        failures = 0;
        if (!task) continue;
        operation = "complete";
        await this.execute(task, controller);
      } catch (error) {
        if (signal.aborted) return;
        if (isFatal(error)) return this.halt(operation, error, controller);
        this.report(new JobWorkerError(operation, false, error));
        if (operation === "complete" && isTaskGone(error)) continue;
        failures += 1;
        await sleep(jobBackoffMs(failures), signal);
      }
    }
  }

  private async claim(signal: AbortSignal) {
    const { workerId, names, waitSeconds } = this.settings;
    const result = await this.transport.json(
      JOB_WORKER_PATHS.claim,
      jsonRequest({ workerId, handlers: names, waitSeconds }, "POST", undefined, signal),
      JobClaimResultSchema,
    );
    return result.task;
  }

  private async execute(task: JobTask, worker: AbortController) {
    const taskController = new AbortController();
    const abortTask = () => taskController.abort(worker.signal.reason);
    worker.signal.addEventListener("abort", abortTask, { once: true });
    const heartbeat = this.startHeartbeat(task.taskId, taskController, worker);
    try {
      const outcome = await this.runHandler(task, taskController.signal);
      // Platform-cancelled or lost tasks and stopped workers report nothing more.
      if (taskController.signal.aborted) return;
      await this.complete(task.taskId, outcome, worker.signal);
    } finally {
      clearInterval(heartbeat);
      worker.signal.removeEventListener("abort", abortTask);
    }
  }

  private async runHandler(task: JobTask, signal: AbortSignal): Promise<JobCompletion> {
    const handler = Object.hasOwn(this.options.handlers, task.handler)
      ? this.options.handlers[task.handler]
      : undefined;
    if (!handler) return { status: "failed", message: `No handler named "${task.handler}"` };
    try {
      await handler(task, { signal, effectKey: task.effectKey, attempt: task.attempt });
      return { status: "succeeded" };
    } catch (error) {
      // The handler's failure is the task outcome, reported to the platform below.
      return { status: "failed", message: failureMessage(error, this.options.token) };
    }
  }

  private startHeartbeat(taskId: string, task: AbortController, worker: AbortController) {
    let inFlight = false;
    const beat = async () => {
      if (inFlight || task.signal.aborted) return;
      inFlight = true;
      try {
        const result = await this.transport.json(
          JOB_WORKER_PATHS.heartbeat(taskId),
          jsonRequest({}, "POST", undefined, worker.signal),
          JobHeartbeatResultSchema,
        );
        if (result.cancelled) task.abort(new Error("Task cancelled by the platform"));
      } catch (error) {
        if (worker.signal.aborted) return;
        if (isFatal(error)) this.halt("heartbeat", error, worker);
        else if (isTaskGone(error)) task.abort(new Error("Task no longer known by the platform"));
        else this.report(new JobWorkerError("heartbeat", false, error));
      } finally {
        inFlight = false;
      }
    };
    return setInterval(() => void beat(), HEARTBEAT_INTERVAL_MS);
  }

  private async complete(taskId: string, completion: JobCompletion, signal: AbortSignal) {
    await this.transport.json(
      JOB_WORKER_PATHS.complete(taskId),
      jsonRequest(completion, "POST", undefined, signal),
      JobCompletionResultSchema,
    );
  }
}

/**
 * Create a pull-based application job worker (ADR-032). It long-polls the platform backend for
 * tasks addressed to its handlers, heartbeats while a handler runs and reports the outcome.
 * Handler names are validated immediately; call `start()` to begin claiming.
 */
export function createJobWorker(options: JobWorkerOptions): JobWorker {
  return new JobWorkerLoop(options);
}

export type JobWorkerEnvironment = Readonly<Record<string, string | undefined>>;
export type JobWorkerOverrides = Partial<
  Pick<JobWorkerOptions, "workerId" | "concurrency" | "waitSeconds" | "fetch" | "onError">
>;

function environmentOrigin(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new Error("GODSEYE_APP_URL is not a valid URL", { cause: error });
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password)
    throw new Error("GODSEYE_APP_URL must be a bare application origin");
  return url.origin;
}

/** Server process environment; the SDK also ships to browsers, where `process` does not exist. */
function processEnvironment(): JobWorkerEnvironment {
  const host = globalThis as { process?: { env?: JobWorkerEnvironment } };
  return host.process?.env ?? {};
}

/**
 * Build a worker from `GODSEYE_APP_URL`, `GODSEYE_PROJECT_ID`, `GODSEYE_ENVIRONMENT_ID` and
 * `GODSEYE_JOBS_TOKEN`. Returns `undefined` when the URL or token is absent (jobs are not enabled
 * for this deployment) and throws on partial or invalid configuration. The worker is not started.
 */
export function jobWorkerFromEnvironment(
  handlers: Record<string, JobHandlerFn>,
  env: JobWorkerEnvironment = processEnvironment(),
  overrides: JobWorkerOverrides = {},
): JobWorker | undefined {
  const url = env.GODSEYE_APP_URL?.trim();
  const token = env.GODSEYE_JOBS_TOKEN?.trim();
  if (!url || !token) return undefined;
  const projectId = env.GODSEYE_PROJECT_ID?.trim();
  const environmentId = env.GODSEYE_ENVIRONMENT_ID?.trim();
  if (!projectId || !environmentId)
    throw new Error("Job worker needs GODSEYE_PROJECT_ID and GODSEYE_ENVIRONMENT_ID");
  return createJobWorker({
    ...overrides,
    baseUrl: environmentOrigin(url),
    scope: { projectId, environmentId },
    token,
    handlers,
  });
}
