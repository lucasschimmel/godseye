import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPLICATION_JOB_WORKER_PATHS,
  ApplicationJobClaimResult,
  type ApplicationJobTask,
  type JobDefinitionView,
} from "@godseye/contracts";
import {
  createApplicationTaskBroker,
  InfrastructureEngine,
  type JobHandlerContext,
} from "@godseye/core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { prepareLocalJobCells } from "../apps/control-api/src/inngest-runtime.js";
import type { NativeJobCell } from "../apps/control-api/src/job-cells-config.js";
import { applicationJobWorkerToken } from "../packages/app-backend/src/index.js";
import { appCookie, appTestIdentity } from "./backend-fixture.js";
import { type InfrastructureFixture, infrastructureFixture } from "./infra-helpers.js";

const MS_PER_TIMEOUT_SECOND = 60;
const GRACE_MS = 30;

/** A handler context whose deadline is `timeoutSeconds * 60 ms` under the test broker. */
function handlerContext(
  input: {
    effectPolicy?: JobDefinitionView["effectPolicy"];
    signal?: AbortSignal;
    timeoutSeconds?: number;
  } = {},
): JobHandlerContext {
  const projectId = randomUUID(),
    environmentId = randomUUID(),
    now = new Date().toISOString();
  return {
    projectId,
    environmentId,
    definition: {
      id: randomUUID(),
      projectId,
      environmentId,
      name: "welcome",
      handler: "app.send-welcome",
      trigger: { kind: "manual" },
      effectPolicy: input.effectPolicy ?? "idempotent",
      limits: {
        maxConcurrent: 1,
        maxAttempts: 1,
        timeoutSeconds: input.timeoutSeconds ?? 1,
        retentionDays: 7,
      },
      revision: 0,
      hash: "a".repeat(64),
      paused: false,
      nextFireAt: null,
      createdAt: now,
    },
    run: {
      id: randomUUID(),
      definitionId: randomUUID(),
      projectId,
      environmentId,
      runId: randomUUID(),
      state: "running",
      trigger: "manual",
      dedupeKey: "manual-dedupe-key",
      attempt: 1,
      scheduledFor: now,
      startedAt: now,
      finishedAt: null,
      reason: null,
      createdAt: now,
    },
    effectKey: "effect-key-1",
    attemptKey: "attempt-key-1",
    signal: input.signal ?? new AbortController().signal,
    assertActive: async () => undefined,
    assertReconciliation: async () => undefined,
    outbox: async () => {
      throw new Error("No outbox in broker tests");
    },
  };
}
const testBroker = () =>
  createApplicationTaskBroker({
    heartbeatGraceMs: GRACE_MS,
    timeoutMs: (seconds) => seconds * MS_PER_TIMEOUT_SECOND,
  });
const claimInput = { workerId: "worker-1", handlers: ["send-welcome"], waitSeconds: 1 };
const idle = () => new AbortController().signal;

describe("application task broker", () => {
  it("fails as worker-unavailable when no worker claims before the deadline", async () => {
    const broker = testBroker();

    const result = await broker.handler.execute(handlerContext());

    expect(result).toEqual({ status: "failed", evidenceRef: "job:worker-unavailable" });
    broker.close();
  });

  it("fails as worker-unavailable when the engine aborts an unclaimed task", async () => {
    const broker = testBroker();
    const abort = new AbortController();
    const pending = broker.handler.execute(
      handlerContext({ signal: abort.signal, timeoutSeconds: 100 }),
    );

    abort.abort();

    expect(await pending).toEqual({ status: "failed", evidenceRef: "job:worker-unavailable" });
    broker.close();
  });

  it("reports the worker's succeeded completion with the task as evidence", async () => {
    const broker = testBroker();
    const pending = broker.handler.execute(handlerContext({ timeoutSeconds: 100 }));
    const task = await broker.claim(claimInput, idle());
    if (!task) throw new Error("Task was not offered");

    const accepted = broker.complete(task.taskId, { status: "succeeded", message: "sent" });

    expect(accepted).toEqual({ accepted: true });
    expect(await pending).toEqual({ status: "succeeded", evidenceRef: `app-job:${task.taskId}` });
    expect(broker.lastMessage(task.taskId)).toBe("sent");
    expect(task).toMatchObject({ handler: "send-welcome", effectKey: "effect-key-1", attempt: 1 });
    broker.close();
  });

  it("reports the worker's failed completion as a failed outcome", async () => {
    const broker = testBroker();
    const pending = broker.handler.execute(handlerContext({ timeoutSeconds: 100 }));
    const task = await broker.claim(claimInput, idle());
    if (!task) throw new Error("Task was not offered");

    broker.complete(task.taskId, { status: "failed" });

    expect(await pending).toEqual({
      status: "failed",
      evidenceRef: `app-job:${task.taskId}:failed`,
    });
    broker.close();
  });

  it("marks a silent claimed task of a non-protected definition as worker-lost", async () => {
    const broker = testBroker();
    const pending = broker.handler.execute(handlerContext({ timeoutSeconds: 100 }));

    await broker.claim(claimInput, idle());

    expect(await pending).toEqual({ status: "failed", evidenceRef: "job:worker-lost" });
    broker.close();
  });

  it("marks a silent claimed task of a protected definition as unknown", async () => {
    const broker = testBroker();
    const pending = broker.handler.execute(
      handlerContext({ effectPolicy: "protected", timeoutSeconds: 100 }),
    );

    await broker.claim(claimInput, idle());

    expect(await pending).toEqual({ status: "unknown" });
    broker.close();
  });

  it("keeps a heartbeating task alive past the grace and reports cancellation after abort", async () => {
    const broker = testBroker();
    const abort = new AbortController();
    const pending = broker.handler.execute(
      handlerContext({ signal: abort.signal, timeoutSeconds: 100 }),
    );
    const task = await broker.claim(claimInput, idle());
    if (!task) throw new Error("Task was not offered");
    for (let beat = 0; beat < 3; beat++) {
      await new Promise<void>((resolve) => setTimeout(resolve, GRACE_MS / 2));
      expect(broker.heartbeat(task.taskId).cancelled).toBe(false);
    }

    abort.abort();

    expect(await pending).toEqual({ status: "failed", evidenceRef: "job:worker-lost" });
    expect(broker.heartbeat(task.taskId)).toEqual({ cancelled: true, deadline: task.deadline });
    broker.close();
  });

  it("long-polls until a matching task is offered and serves claims in FIFO order", async () => {
    const broker = testBroker();
    const waiting = broker.claim(claimInput, idle());
    const first = broker.handler.execute(handlerContext({ timeoutSeconds: 100 }));
    const second = broker.handler.execute(handlerContext({ timeoutSeconds: 100 }));

    const claimed = await waiting;
    const next = await broker.claim(claimInput, idle());
    if (!claimed || !next) throw new Error("Tasks were not offered");
    broker.complete(claimed.taskId, { status: "succeeded" });
    broker.complete(next.taskId, { status: "succeeded" });

    expect((await first).evidenceRef).toBe(`app-job:${claimed.taskId}`);
    expect((await second).evidenceRef).toBe(`app-job:${next.taskId}`);
    expect(broker.announced()).toEqual([
      { workerId: "worker-1", handlers: ["send-welcome"], lastSeenAt: expect.any(String) },
    ]);
    broker.close();
  });

  it("never hands a task to a worker that did not announce its handler", async () => {
    const broker = testBroker();
    const pending = broker.handler.execute(handlerContext());

    const task = await broker.claim({ ...claimInput, handlers: ["other"], waitSeconds: 0 }, idle());

    expect(task).toBeNull();
    expect((await pending).evidenceRef).toBe("job:worker-unavailable");
    broker.close();
  });

  it("refuses a second completion and an unknown task with typed errors", async () => {
    const broker = testBroker();
    const pending = broker.handler.execute(handlerContext({ timeoutSeconds: 100 }));
    const task = await broker.claim(claimInput, idle());
    if (!task) throw new Error("Task was not offered");
    broker.complete(task.taskId, { status: "succeeded" });
    await pending;

    expect(() => broker.complete(task.taskId, { status: "failed" })).toThrow(
      expect.objectContaining({ code: "JOB_TASK_CONFLICT" }),
    );
    expect(() => broker.heartbeat(randomUUID())).toThrow(
      expect.objectContaining({ code: "JOB_TASK_NOT_FOUND" }),
    );
    broker.close();
  });

  it("releases waiting claims and settles pending tasks on close", async () => {
    const broker = testBroker();
    const waiting = broker.claim({ ...claimInput, handlers: ["other"] }, idle());
    const pending = broker.handler.execute(handlerContext({ timeoutSeconds: 100 }));

    broker.close();

    expect(await waiting).toBeNull();
    expect((await pending).evidenceRef).toBe("job:worker-unavailable");
  });

  it("ends a long-poll as soon as the worker's request is aborted", async () => {
    const broker = testBroker();
    const abort = new AbortController();
    const waiting = broker.claim({ ...claimInput, waitSeconds: 25 }, abort.signal);

    abort.abort();

    expect(await waiting).toBeNull();
    broker.close();
  });
});

/** Reserves an ephemeral loopback port, then releases it for the runtime under test. */
async function freePort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Runtime fixture port missing");
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return address.port;
}

describe("application job workers on a native cell", () => {
  let fixture: InfrastructureFixture | undefined;
  let root: string | undefined;
  let runtime: Awaited<ReturnType<typeof prepareLocalJobCells>> | undefined;
  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
    await fixture?.store.close();
    fixture = undefined;
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  async function started() {
    const active = await infrastructureFixture();
    fixture = active;
    root = await mkdtemp(join(tmpdir(), "godseye-app-worker-"));
    const cell: NativeJobCell = {
      engine: "native",
      projectId: active.project.id,
      environmentId: active.development.id,
      applicationPort: await freePort(),
    };
    await active.core.configureBackend(
      { ...active.freshOwner(), authenticatedAt: new Date().toISOString() },
      active.project.id,
      active.development.id,
      {
        expectedRevision: 0,
        expectedProjectRevision: active.project.revision,
        expectedEnvironmentRevision: active.development.revision,
        configuration: {
          enabled: true,
          registrationEnabled: true,
          allowedOrigins: ["http://localhost:4731"],
          maxFileMiB: 8,
          storageMiB: 32,
          maxFiles: 10,
          eventRetention: 100,
        },
      },
      randomUUID(),
    );
    const prepared = await prepareLocalJobCells({
      store: active.store,
      rootDirectory: join(root, "applications"),
      stateDirectory: join(root, "state"),
      cells: [cell],
      applicationRoutes(registry) {
        registry.post(
          "/register",
          z.object({ plan: z.string() }),
          z.object({ accepted: z.boolean() }),
          async (context) => {
            await context.emitEvent({
              type: "user.registered",
              payload: { plan: context.input.plan },
              idempotencyKey: "app-worker-registration",
            });
            return { accepted: true };
          },
        );
      },
    });
    runtime = prepared;
    const infrastructure = new InfrastructureEngine(active.store, {
      ...active.configuration,
      jobs: prepared.jobs,
    });
    prepared.bind(infrastructure);
    await prepared.start({ signal: new AbortController().signal, onFailure: () => undefined });
    const baseUrl = `http://127.0.0.1:${cell.applicationPort}/api/app/v1`;
    const scope = {
      "Content-Type": "application/json",
      "X-Godseye-Project": active.project.id,
      "X-Godseye-Environment": active.development.id,
    };
    return { active, cell, runtime: prepared, infrastructure, baseUrl, scope };
  }
  const definitionInput = (
    active: InfrastructureFixture,
    environment: InfrastructureFixture["development"],
  ) => ({
    projectId: active.project.id,
    environmentId: environment.id,
    expectedEnvironmentRevision: environment.revision,
    name: "send-welcome",
    handler: "app.send-welcome",
    trigger: { kind: "event" as const, eventType: "user.registered" },
    effectPolicy: "idempotent" as const,
    limits: { maxConcurrent: 1, maxAttempts: 1, timeoutSeconds: 20, retentionDays: 7 },
  });

  it("accepts app handlers only in cells that carry a worker broker", async () => {
    const { active, infrastructure } = await started();
    const owner = active.freshOwner();
    const local = await infrastructure.jobs.registerDefinition(
      owner,
      { ...definitionInput(active, active.development), trigger: { kind: "manual" } },
      randomUUID(),
    );
    const remote = await infrastructure.jobs.registerDefinition(
      owner,
      { ...definitionInput(active, active.production), trigger: { kind: "manual" } },
      randomUUID(),
    );

    const queued = await infrastructure.jobs.trigger(
      owner,
      local.id,
      { expectedRevision: local.revision, dedupeKey: "app-worker-manual" },
      randomUUID(),
    );
    const refused = infrastructure.jobs.trigger(
      owner,
      remote.id,
      { expectedRevision: remote.revision, dedupeKey: "app-worker-manual" },
      randomUUID(),
    );
    const unknown = infrastructure.jobs.registerDefinition(
      owner,
      { ...definitionInput(active, active.development), environmentId: randomUUID() },
      randomUUID(),
    );

    expect(queued.state).toBe("queued");
    await expect(refused).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await expect(unknown).rejects.toBeInstanceOf(Error);
  });

  it("runs an application event through a pulling worker to succeeded", async () => {
    const { active, cell, runtime: live, infrastructure, baseUrl, scope } = await started();
    const definition = await infrastructure.jobs.registerDefinition(
      active.freshOwner(),
      definitionInput(active, active.development),
      randomUUID(),
    );
    const browser = { ...scope, Origin: `http://127.0.0.1:${cell.applicationPort}` };
    const registration = await fetch(`${baseUrl}/auth/sign-up/email`, {
      method: "POST",
      headers: browser,
      body: JSON.stringify(appTestIdentity),
    });
    await fetch(`${baseUrl}/custom/register`, {
      method: "POST",
      headers: { ...browser, Cookie: appCookie(registration), "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ plan: "pro" }),
    });
    const worker = { ...scope, Authorization: `Bearer ${live.jobWorkerToken(cell.environmentId)}` };
    const claimed: ApplicationJobTask[] = [];
    const deadline = Date.now() + 30_000;
    const work = (async () => {
      while (!claimed.length && Date.now() < deadline) {
        const response = await fetch(`${baseUrl}${APPLICATION_JOB_WORKER_PATHS.claim}`, {
          method: "POST",
          headers: worker,
          body: JSON.stringify({ workerId: "e2e", handlers: ["send-welcome"], waitSeconds: 2 }),
        });
        const { task } = ApplicationJobClaimResult.parse(await response.json());
        if (!task) continue;
        claimed.push(task);
        await fetch(`${baseUrl}${APPLICATION_JOB_WORKER_PATHS.complete(task.taskId)}`, {
          method: "POST",
          headers: worker,
          body: JSON.stringify({ status: "succeeded", message: "welcome sent" }),
        });
      }
    })();

    let succeeded = false;
    while (!succeeded && Date.now() < deadline) {
      await infrastructure.jobs.tick();
      await infrastructure.foundation.tick("app-worker-test");
      await infrastructure.jobs.tick();
      const overview = await infrastructure.jobs.overview(active.freshOwner());
      succeeded = overview.runs.some(
        (run) => run.definitionId === definition.id && run.state === "succeeded",
      );
      if (!succeeded) await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    await work;

    expect(succeeded).toBe(true);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.trigger).toBe("event");
    expect(claimed[0]?.event).toMatchObject({ type: "user.registered", payload: { plan: "pro" } });
    expect(live.jobWorkers(cell.environmentId).map((entry) => entry.workerId)).toEqual(["e2e"]);
  }, 60_000);

  it("refuses a wrong worker token and any browser origin", async () => {
    const { active, cell, runtime: live, baseUrl, scope } = await started();
    const token = live.jobWorkerToken(cell.environmentId);
    const body = JSON.stringify({ workerId: "w", handlers: ["send-welcome"] });
    const url = `${baseUrl}${APPLICATION_JOB_WORKER_PATHS.claim}`;

    const wrong = await fetch(url, {
      method: "POST",
      headers: { ...scope, Authorization: `Bearer ${"x".repeat(token.length)}` },
      body,
    });
    const browser = await fetch(url, {
      method: "POST",
      headers: {
        ...scope,
        Authorization: `Bearer ${token}`,
        Origin: `http://127.0.0.1:${cell.applicationPort}`,
      },
      body,
    });
    const valid = await fetch(url, {
      method: "POST",
      headers: { ...scope, Authorization: `Bearer ${token}` },
      body,
    });

    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ error: { code: "JOB_WORKER_UNAUTHORIZED" } });
    expect(browser.status).toBe(403);
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ task: null });
    expect(token).not.toBe(
      applicationJobWorkerToken("y".repeat(64), {
        projectId: active.project.id,
        environmentId: active.development.id,
      }),
    );
  });
});
