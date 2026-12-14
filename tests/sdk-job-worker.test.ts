// Application job worker SDK (ADR-032) against an in-memory fake backend speaking the contract.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  APP_API_HEADER,
  APP_API_VERSION,
  APP_ENVIRONMENT_HEADER,
  APP_PROJECT_HEADER,
} from "../packages/app-backend/src/contracts.js";
import * as contract from "../packages/contracts/src/application-job-worker.js";
import {
  createJobWorker,
  type JobHandlerFn,
  type JobTask,
  type JobWorker,
  JobWorkerError,
  jobWorkerFromEnvironment,
} from "../packages/sdk/src/index.js";
import * as mirror from "../packages/sdk/src/job-protocol.js";
import { jobBackoffMs } from "../packages/sdk/src/jobs.js";

const baseUrl = "http://localhost:4731";
const scope = { projectId: randomUUID(), environmentId: randomUUID() };
const token = `synthetic-worker-token-${"a".repeat(32)}`;
const APP_BASE = "/api/app/v1";
type Step = "network" | number;

function task(overrides: Partial<JobTask> = {}): JobTask {
  return contract.ApplicationJobTask.parse({
    taskId: randomUUID(),
    handler: "send-welcome",
    trigger: "event",
    attempt: 2,
    effectKey: "run-123:send-welcome",
    scheduledFor: "2026-12-14T00:00:00.000Z",
    deadline: "2026-12-14T00:05:00.000Z",
    event: {
      id: randomUUID(),
      type: "user.signed-up",
      userId: "user-1",
      payload: { plan: "free" },
      occurredAt: "2026-12-14T00:00:00.000Z",
    },
    ...overrides,
  });
}

/** Fake platform backend: validates every request with the contract schemas. */
function fakeBackend(options: { claimSteps?: Step[]; cancelOnHeartbeat?: boolean } = {}) {
  const claimSteps = [...(options.claimSteps ?? [])];
  const queue: JobTask[] = [];
  const waiters: ((task: JobTask) => void)[] = [];
  const state = {
    claims: [] as z.infer<typeof contract.ApplicationJobClaim>[],
    heartbeats: [] as string[],
    completions: [] as {
      taskId: string;
      body: z.infer<typeof contract.ApplicationJobCompletion>;
    }[],
    violations: [] as string[],
  };
  const reply = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { [APP_API_HEADER]: APP_API_VERSION } });
  const longPoll = (signal: AbortSignal | null | undefined) =>
    new Promise<Response>((resolve, reject) => {
      const next = queue.shift();
      if (next) return resolve(reply(contract.ApplicationJobClaimResult.parse({ task: next })));
      waiters.push((claimed) => resolve(reply({ task: claimed })));
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    if (headers.get("Authorization") !== `Bearer ${token}`) state.violations.push("auth");
    if (headers.get(APP_PROJECT_HEADER) !== scope.projectId) state.violations.push("project");
    if (headers.get(APP_ENVIRONMENT_HEADER) !== scope.environmentId) state.violations.push("env");
    if (headers.get(APP_API_HEADER) !== APP_API_VERSION) state.violations.push("version");
    const body: unknown = JSON.parse(String(init?.body ?? "null"));
    const path = url.pathname.slice(APP_BASE.length);
    if (path === contract.APPLICATION_JOB_WORKER_PATHS.claim) {
      state.claims.push(contract.ApplicationJobClaim.parse(body));
      const step = claimSteps.shift();
      if (step === "network") throw new TypeError("fetch failed");
      if (typeof step === "number") return reply({ error: { code: "REJECTED" } }, step);
      return longPoll(init?.signal);
    }
    const match = /^\/jobs\/worker\/tasks\/([^/]+)\/(heartbeat|complete)$/.exec(path);
    if (match?.[2] === "heartbeat" && match[1]) {
      state.heartbeats.push(match[1]);
      const cancelled = options.cancelOnHeartbeat ?? false;
      return reply(
        contract.ApplicationJobHeartbeatResult.parse({ cancelled, deadline: task().deadline }),
      );
    }
    if (match?.[2] === "complete" && match[1]) {
      state.completions.push({
        taskId: match[1],
        body: contract.ApplicationJobCompletion.parse(body),
      });
      return reply({ accepted: true });
    }
    state.violations.push(`path:${path}`);
    return reply({ error: { code: "NOT_FOUND" } }, 404);
  };
  const enqueue = (item: JobTask) => {
    const waiter = waiters.shift();
    if (waiter) waiter(item);
    else queue.push(item);
  };
  return { fetch, enqueue, state };
}

const workers: JobWorker[] = [];
function worker(
  backend: ReturnType<typeof fakeBackend>,
  handlers: Record<string, JobHandlerFn>,
  onError: (error: Error) => void = () => undefined,
) {
  const created = createJobWorker({
    baseUrl,
    scope,
    token,
    handlers,
    concurrency: 1,
    workerId: "worker-test",
    fetch: backend.fetch,
    onError,
  });
  workers.push(created);
  return created;
}
afterEach(async () => {
  await Promise.all(workers.splice(0).map((item) => item.stop()));
  vi.useRealTimers();
});

describe("application job worker SDK", () => {
  it("runs a claimed task's handler and completes it as succeeded", async () => {
    const backend = fakeBackend();
    const seen: { handler: string; effectKey: string; attempt: number }[] = [];
    const claimed = task();
    const subject = worker(backend, {
      "send-welcome": async (item, context) => {
        seen.push({
          handler: item.handler,
          effectKey: context.effectKey,
          attempt: context.attempt,
        });
      },
    });

    subject.start();
    backend.enqueue(claimed);
    await vi.waitFor(() => expect(backend.state.completions).toHaveLength(1));

    expect(seen).toEqual([{ handler: "send-welcome", effectKey: claimed.effectKey, attempt: 2 }]);
    expect(backend.state.completions[0]).toEqual({
      taskId: claimed.taskId,
      body: { status: "succeeded" },
    });
    expect(backend.state.claims[0]).toEqual({
      workerId: "worker-test",
      handlers: ["send-welcome"],
      waitSeconds: 20,
    });
    expect(backend.state.violations).toEqual([]);
  });

  it("completes a throwing handler as failed with a truncated, token-free message", async () => {
    const backend = fakeBackend();
    const subject = worker(backend, {
      "send-welcome": async () => {
        throw new Error(`${token} ${"y".repeat(800)}`);
      },
    });

    subject.start();
    backend.enqueue(task());
    await vi.waitFor(() => expect(backend.state.completions).toHaveLength(1));

    const body = backend.state.completions[0]?.body;
    expect(body?.status).toBe("failed");
    expect(body?.message).toHaveLength(500);
    expect(body?.message?.startsWith("[redacted] yyy")).toBe(true);
    expect(body?.message).not.toContain(token);
  });

  it("aborts the handler's signal when a heartbeat answers cancelled", async () => {
    vi.useFakeTimers();
    const backend = fakeBackend({ cancelOnHeartbeat: true });
    let observed: AbortSignal | undefined;
    const subject = worker(backend, {
      "send-welcome": (_item, { signal }) => {
        observed = signal;
        return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      },
    });

    subject.start();
    backend.enqueue(task());
    await vi.advanceTimersByTimeAsync(10_500);

    expect(backend.state.heartbeats).toHaveLength(1);
    expect(observed?.aborted).toBe(true);
    expect(backend.state.completions).toEqual([]);
    expect(subject.running).toBe(true);
  });

  it("stops the worker and reports the error when the backend answers 401", async () => {
    const backend = fakeBackend({ claimSteps: [401] });
    const errors: Error[] = [];
    const subject = worker(backend, { "send-welcome": async () => undefined }, (error) =>
      errors.push(error),
    );

    subject.start();
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    expect(subject.running).toBe(false);
    expect(errors[0]).toBeInstanceOf(JobWorkerError);
    expect(errors[0]).toMatchObject({ operation: "claim", fatal: true, cause: { status: 401 } });
    expect(errors[0]?.message).not.toContain(token);
    await subject.stop();
    expect(backend.state.claims).toHaveLength(1);
  });

  it("reports a network error and retries the claim after a backoff", async () => {
    vi.useFakeTimers();
    const backend = fakeBackend({ claimSteps: ["network"] });
    const errors: Error[] = [];
    const ran: string[] = [];
    const subject = worker(
      backend,
      { "send-welcome": async (item) => void ran.push(item.taskId) },
      (error) => errors.push(error),
    );
    const claimed = task();

    subject.start();
    backend.enqueue(claimed);
    await vi.advanceTimersByTimeAsync(0);
    const claimsBeforeBackoff = backend.state.claims.length;
    await vi.advanceTimersByTimeAsync(1_300);

    expect(claimsBeforeBackoff).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ operation: "claim", fatal: false });
    expect(ran).toEqual([claimed.taskId]);
    expect(subject.running).toBe(true);
  });

  it("aborts an in-flight handler and long-poll on stop and resolves", async () => {
    const backend = fakeBackend();
    let observed: AbortSignal | undefined;
    const subject = worker(backend, {
      "send-welcome": (_item, { signal }) => {
        observed = signal;
        return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      },
    });
    subject.start();
    backend.enqueue(task());
    await vi.waitFor(() => expect(observed).toBeDefined());

    await subject.stop();

    expect(observed?.aborted).toBe(true);
    expect(subject.running).toBe(false);
    expect(backend.state.completions).toEqual([]);
  });

  it("refuses invalid handler names at creation", () => {
    const create = (name: string) => () =>
      createJobWorker({ baseUrl, scope, token, handlers: { [name]: async () => undefined } });

    expect(create("Send-Welcome")).toThrow(/Invalid job handler name/);
    expect(create("1-cleanup")).toThrow(/Invalid job handler name/);
    expect(create("send_welcome")).toThrow(/Invalid job handler name/);
    expect(create("x".repeat(61))).toThrow(/Invalid job handler name/);
    expect(create("nightly-cleanup")).not.toThrow();
  });

  it("bounds the retry backoff between 1 and 30 seconds", () => {
    expect(jobBackoffMs(1, () => 0)).toBe(1_000);
    expect(jobBackoffMs(2, () => 0.5)).toBe(2_000);
    expect(jobBackoffMs(20, () => 1)).toBe(30_000);
  });
});

describe("jobWorkerFromEnvironment", () => {
  const handlers = { "nightly-cleanup": async () => undefined };
  const complete = {
    GODSEYE_APP_URL: `${baseUrl}/`,
    GODSEYE_PROJECT_ID: scope.projectId,
    GODSEYE_ENVIRONMENT_ID: scope.environmentId,
    GODSEYE_JOBS_TOKEN: token,
  };

  it("returns undefined when the token or URL is absent", () => {
    expect(jobWorkerFromEnvironment(handlers, { ...complete, GODSEYE_JOBS_TOKEN: "" })).toBe(
      undefined,
    );
    expect(jobWorkerFromEnvironment(handlers, { ...complete, GODSEYE_APP_URL: undefined })).toBe(
      undefined,
    );
  });

  it("throws on partial or invalid configuration without echoing the token", () => {
    const partial = () =>
      jobWorkerFromEnvironment(handlers, { ...complete, GODSEYE_ENVIRONMENT_ID: undefined });
    const badUrl = () =>
      jobWorkerFromEnvironment(handlers, { ...complete, GODSEYE_APP_URL: `${baseUrl}/api` });
    const badScope = () =>
      jobWorkerFromEnvironment(handlers, { ...complete, GODSEYE_PROJECT_ID: "not-a-uuid" });

    expect(partial).toThrow(/GODSEYE_ENVIRONMENT_ID/);
    expect(badUrl).toThrow(/bare application origin/);
    expect(badScope).toThrow();
  });

  it("builds an idle worker from a complete configuration", () => {
    const created = jobWorkerFromEnvironment(handlers, complete);

    expect(created?.running).toBe(false);
  });
});

describe("SDK job protocol mirror", () => {
  it("stays equal to the platform contract", () => {
    const id = randomUUID();
    const pairs: [z.ZodType, z.ZodType][] = [
      [mirror.JobHandlerName, contract.ApplicationJobHandlerName],
      [mirror.JobTaskSchema, contract.ApplicationJobTask],
      [mirror.JobClaimResultSchema, contract.ApplicationJobClaimResult],
      [mirror.JobHeartbeatResultSchema, contract.ApplicationJobHeartbeatResult],
      [mirror.JobCompletionResultSchema, contract.ApplicationJobCompletionResult],
      [mirror.JobWorkerId, contract.ApplicationJobClaim.shape.workerId],
    ];

    for (const [local, platform] of pairs)
      expect(z.toJSONSchema(local, { io: "input" })).toEqual(
        z.toJSONSchema(platform, { io: "input" }),
      );
    expect(mirror.JOB_HANDLER_PREFIX).toBe(contract.APPLICATION_JOB_HANDLER_PREFIX);
    expect(mirror.JOB_MAX_WAIT_SECONDS).toBe(contract.APPLICATION_JOB_MAX_WAIT_SECONDS);
    expect(mirror.JOB_HEARTBEAT_GRACE_SECONDS).toBe(
      contract.APPLICATION_JOB_HEARTBEAT_GRACE_SECONDS,
    );
    expect(mirror.JOB_MAX_HANDLERS).toBe(
      z.toJSONSchema(contract.ApplicationJobClaim.shape.handlers).maxItems,
    );
    expect(mirror.JOB_MESSAGE_LIMIT).toBe(
      z.toJSONSchema(contract.ApplicationJobCompletion.shape.message.unwrap()).maxLength,
    );
    expect(mirror.JOB_WORKER_PATHS.claim).toBe(contract.APPLICATION_JOB_WORKER_PATHS.claim);
    expect(mirror.JOB_WORKER_PATHS.heartbeat(id)).toBe(
      contract.APPLICATION_JOB_WORKER_PATHS.heartbeat(id),
    );
    expect(mirror.JOB_WORKER_PATHS.complete(id)).toBe(
      contract.APPLICATION_JOB_WORKER_PATHS.complete(id),
    );
  });
});
