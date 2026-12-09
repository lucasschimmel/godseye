import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InfrastructureEngine } from "@godseye/core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { prepareLocalJobCells } from "../apps/control-api/src/inngest-runtime.js";
import type { NativeJobCell } from "../apps/control-api/src/job-cells-config.js";
import { appCookie, appTestIdentity } from "./backend-fixture.js";
import { type InfrastructureFixture, infrastructureFixture } from "./infra-helpers.js";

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

describe("native job cell runtime composition", () => {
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

  async function setup() {
    fixture = await infrastructureFixture();
    root = await mkdtemp(join(tmpdir(), "godseye-native-jobs-"));
    const active = fixture;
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
    const options = {
      store: active.store,
      rootDirectory: join(root, "applications"),
      stateDirectory: join(root, "state"),
      cells: [cell],
    };
    return { fixture: active, cell, options, stateDirectory: options.stateDirectory };
  }
  /** Prepares, binds and starts the runtime against the shared owner store. */
  async function started(extra: Partial<Parameters<typeof prepareLocalJobCells>[0]> = {}) {
    const context = await setup();
    const prepared = await prepareLocalJobCells({ ...context.options, ...extra });
    runtime = prepared;
    const infrastructure = new InfrastructureEngine(context.fixture.store, {
      ...context.fixture.configuration,
      jobs: prepared.jobs,
    });
    prepared.bind(infrastructure);
    const failures: unknown[] = [];
    await prepared.start({
      signal: new AbortController().signal,
      onFailure: () => failures.push(new Error("runtime failure")),
    });
    return { ...context, runtime: prepared, infrastructure, failures };
  }

  it("declares the cell as native and never as an Inngest cell", async () => {
    const { options, cell } = await setup();

    runtime = await prepareLocalJobCells(options);

    expect(runtime.jobs.nativeEnvironmentIds?.has(cell.environmentId)).toBe(true);
    expect(runtime.jobs.inngestEnvironmentIds).toBeUndefined();
  });

  it("starts without an Inngest engine and reports native evidence for the cell", async () => {
    const { runtime: active, cell, stateDirectory, failures } = await started();

    const evidence = active.evidence(cell.environmentId);

    expect(evidence.jobs).toBe(`native:${cell.environmentId}`);
    expect(evidence.identity).toMatch(/\S/);
    expect(existsSync(join(stateDirectory, "inngest"))).toBe(false);
    expect(failures).toHaveLength(0);
  });

  it("reports local_native in the owner jobs overview once bound", async () => {
    const { infrastructure, fixture } = await started();

    const overview = await infrastructure.jobs.overview(fixture.freshOwner());

    expect(overview.engine.state).toBe("local_native");
  });

  it("refuses evidence after close and closes idempotently without touching the owner store", async () => {
    const { runtime: active, cell, fixture } = await started();

    await active.close();
    await active.close();

    expect(() => active.evidence(cell.environmentId)).toThrow(/unavailable/i);
    expect(
      (await fixture.core.listProjects(fixture.freshOwner())).map((project) => project.id),
    ).toContain(fixture.project.id);
  });

  it("runs an application event published over the cell's HTTP listener to completion", async () => {
    const {
      infrastructure,
      fixture: active,
      cell,
      failures,
    } = await started({
      applicationRoutes(registry) {
        registry.post(
          "/publish",
          z.object({ revision: z.number() }),
          z.object({ accepted: z.boolean() }),
          async (context) => {
            await context.emitEvent({
              type: "document.updated",
              payload: { revision: context.input.revision },
              idempotencyKey: "native-runtime-publication",
            });
            return { accepted: true };
          },
        );
      },
    });
    const definition = await infrastructure.jobs.registerDefinition(
      active.freshOwner(),
      {
        projectId: active.project.id,
        environmentId: active.development.id,
        expectedEnvironmentRevision: active.development.revision,
        name: "native-runtime-publication",
        handler: "application.archive",
        trigger: { kind: "event", eventType: "document.updated" },
        effectPolicy: "read_only",
        limits: { maxConcurrent: 1, maxAttempts: 1, timeoutSeconds: 10, retentionDays: 7 },
      },
      randomUUID(),
    );
    const baseUrl = `http://127.0.0.1:${cell.applicationPort}/api/app/v1`;
    const headers = {
      "Content-Type": "application/json",
      Origin: `http://127.0.0.1:${cell.applicationPort}`,
      "X-Godseye-Project": active.project.id,
      "X-Godseye-Environment": active.development.id,
    };
    const registration = await fetch(`${baseUrl}/auth/sign-up/email`, {
      method: "POST",
      headers,
      body: JSON.stringify(appTestIdentity),
    });
    const published = await fetch(`${baseUrl}/custom/publish`, {
      method: "POST",
      headers: { ...headers, Cookie: appCookie(registration), "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ revision: 42 }),
    });

    const deadline = Date.now() + 20_000;
    let succeeded = false;
    while (!succeeded && Date.now() < deadline) {
      await infrastructure.jobs.tick();
      await infrastructure.foundation.tick("native-runtime-test");
      await infrastructure.jobs.tick();
      const overview = await infrastructure.jobs.overview(active.freshOwner());
      succeeded = overview.runs.some(
        (run) => run.definitionId === definition.id && run.state === "succeeded",
      );
      if (!succeeded) await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }

    expect(registration.status).toBe(200);
    expect(published.status).toBe(200);
    expect(succeeded).toBe(true);
    expect((await infrastructure.jobs.overview(active.freshOwner())).runs).toHaveLength(1);
    expect(failures).toHaveLength(0);
  }, 60_000);
});
