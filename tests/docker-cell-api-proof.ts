import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  CellProvision,
  CONTROL_API_HEADER,
  CONTROL_API_VERSION,
  DatabaseOverview,
  DatabasePreparation,
  InfrastructureAllocation,
  InfrastructurePreparation,
  type ProjectView,
} from "@godseye/contracts";
import { InfrastructureEngine } from "@godseye/core";
import { serve } from "@hono/node-server";
import { createApp } from "../apps/control-api/src/app.js";
import { configuredCellProviders } from "../apps/control-api/src/cell-providers.js";
import { createComposedCellRuntime } from "../apps/control-api/src/composed-cell-runtime.js";
import { loadConfiguration } from "../apps/control-api/src/config.js";
import { configuredDockerCells } from "../apps/control-api/src/docker-cell-client.js";
import { FileView } from "../packages/app-backend/src/index.js";
import { ownerAuthFixture } from "./owner-auth-fixture.js";

async function proof() {
  const image = process.env.GODSEYE_CELL_PROOF_IMAGE;
  const docker = await configuredDockerCells(process.env);
  if (!image || !docker?.provider.qualified)
    throw new Error("Dedicated helper proof is unavailable");
  const fixture = await ownerAuthFixture();
  const postgres = configuredCellProviders();
  const projectInput = {
    name: "Disposable isolated cell proof",
    slug: "isolated-cell-proof",
    kind: "web" as const,
    description: "Ephemeral qualification database",
  };
  const controller = new AbortController();
  const bound =
    postgres && process.env.GODSEYE_CELL_PROOF_DIRECTORY
      ? await fixture.core.createProject(
          {
            id: fixture.identity.ownerId,
            kind: "owner",
            projectIds: [],
          },
          projectInput,
          randomUUID(),
        )
      : undefined;
  const scope = bound?.environments.find((item) => item.kind === "development");
  const stateDirectory = process.env.GODSEYE_CELL_PROOF_DIRECTORY;
  const composed =
    postgres && bound && scope && stateDirectory
      ? createComposedCellRuntime({
          store: fixture.store,
          rootDirectory: stateDirectory,
          stateDirectory,
          postgres: postgres.applicationPostgres,
          signal: controller.signal,
          cells: [
            {
              engine: "inngest",
              projectId: bound.id,
              environmentId: scope.id,
              enginePort: 49100,
              workerPort: 49101,
              applicationPort: 49102,
              gatewayPort: 49103,
              gatewayGrpcPort: 49104,
              executorGrpcPort: 49105,
            },
          ],
        })
      : undefined;
  let failActivation = Boolean(composed);
  const engine = new InfrastructureEngine(fixture.store, {
    ...docker,
    ...postgres,
    jobs: composed?.jobs,
    cellRuntime: composed && {
      ...composed.runtime,
      async ensure(input) {
        if (failActivation) {
          failActivation = false;
          throw new Error("Injected one-time application bootstrap failure");
        }
        try {
          return await composed.runtime.ensure(input);
        } catch (error) {
          const summary = error instanceof Error ? error.message : "Unknown failure";
          console.error(
            "Application bootstrap failed:",
            summary.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted]"),
          );
          throw error;
        }
      },
    },
  });
  composed?.bind(engine);
  let app: ReturnType<typeof createApp> | undefined;
  const listener = serve({
    fetch: (incoming) => app?.fetch(incoming) ?? new Response(null, { status: 503 }),
    hostname: "127.0.0.1",
    port: 0,
  });
  try {
    await once(listener, "listening");
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Proof listener is missing");
    const { port } = address;
    app = createApp(
      fixture.core,
      loadConfiguration({ GODSEYE_MODE: "local", GODSEYE_API_PORT: String(port) }),
      fixture.identity,
      engine.foundation,
      undefined,
      engine,
    );
    const session = await fixture.session();
    async function request<T>(
      path: string,
      method = "GET",
      body?: unknown,
      key = randomUUID(),
    ): Promise<T> {
      const headers = new Headers(session.headers);
      headers.delete("host");
      headers.set(CONTROL_API_HEADER, CONTROL_API_VERSION);
      headers.set("idempotency-key", key);
      const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(
          `${method} ${path} returned ${response.status} (${result?.error?.code ?? "UNKNOWN"}) ${result?.error?.message ?? ""}`,
        );
      return result as T;
    }
    const project = bound ?? (await request<ProjectView>("/projects", "POST", projectInput));
    const env = project.environments.find((item) => item.kind === "development");
    if (!env) throw new Error("Proof development environment is missing");
    await request(`/foundation/budgets/${project.id}`, "PUT", {
      limitMicros: 0,
      expectedRevision: 0,
    });
    const capacity = (
      cpuMilliCores: number,
      memoryMiB: number,
      storageGiB: number,
      pids: number,
    ) => ({ cpuMilliCores, memoryMiB, storageGiB, pids });
    const inventory = await request<{ observationRevision: number }>(
      "/infrastructure/inventory",
      "PUT",
      {
        expectedRevision: 0,
        host: {
          name: "Dedicated fixture reservation",
          capacity: capacity(4000, 8192, 16, 4096),
          headroom: capacity(500, 1024, 2, 128),
        },
        guests: [
          { role: "professional", capacity: capacity(2500, 5120, 10, 2048) },
          { role: "games", capacity: capacity(500, 1024, 2, 128) },
        ],
        pool: {
          capacity: capacity(2000, 3072, 8, 512),
          headroom: capacity(250, 256, 1, 32),
          ipv4Pool: "10.53.177.0/24",
          ipv6Pool: "fd53:177:1::/48",
        },
        publicIpv4Count: 1,
      },
    );
    await request("/infrastructure/refresh", "POST", {
      expectedRevision: inventory.observationRevision,
    });
    const preparation = InfrastructurePreparation.parse(
      await request("/infrastructure/preparations", "POST", {
        projectId: project.id,
        environmentId: env.id,
        expectedProjectRevision: project.revision,
        workload: {
          image,
          artifactDigest: image.split("@")[1],
          cpuMilliCores: 250,
          memoryMiB: 512,
          pids: 128,
          temporaryMiB: 8,
          dataGiB: 1,
        },
      }),
    );
    if (composed) {
      await composedProof({
        request,
        engine,
        project,
        environmentId: env.id,
        environmentRevision: env.revision,
        preparation,
      });
      return;
    }
    const created = InfrastructureAllocation.parse(
      await request("/infrastructure/admissions", "POST", {
        preparationId: preparation.id,
        expectedHash: preparation.hash,
      }),
    );
    console.info(`API reserved fixture allocation ${created.id}`);
    if (!(await engine.foundation.tick("dedicated-cell-api-proof")))
      throw new Error("The production worker did not consume the admitted proof");
    const overview = await request<{
      allocations: { id: string; state: string; reason: string | null }[];
    }>("/infrastructure");
    const allocation = overview.allocations.find((item) => item.id === created.id);
    if (allocation?.state !== "verified")
      throw new Error(`Provisioning failed: ${allocation?.reason ?? allocation?.state}`);
    console.info("PASS API provisioned a verified runsc cell");
    const transition = async (action: "stop" | "resume" | "release", expected: string) => {
      const result = InfrastructureAllocation.parse(
        await request(`/infrastructure/allocations/${created.id}/lifecycle`, "POST", {
          action,
          expectedHash: preparation.hash,
        }),
      );
      if (result.state !== expected)
        throw new Error(`Unexpected state after ${action}: ${result.state}`);
      console.info(`PASS API ${action} confirmed`);
    };
    await transition("stop", "quarantined");
    await transition("resume", "verified");
    await delay(250);
    await transition("stop", "quarantined");
    await transition("release", "released");
  } finally {
    controller.abort();
    await composed?.close();
    await new Promise<void>((done) => listener.close(() => done()));
    await fixture.close();
  }
}

async function composedProof(options: {
  request: <T>(
    path: string,
    method?: string,
    body?: unknown,
    key?: ReturnType<typeof randomUUID>,
  ) => Promise<T>;
  engine: InfrastructureEngine;
  project: ProjectView;
  environmentId: string;
  environmentRevision: number;
  preparation: ReturnType<typeof InfrastructurePreparation.parse>;
}) {
  const { request, engine, project, environmentId, environmentRevision, preparation } = options;
  const origin = "http://127.0.0.1:49102";
  const database = DatabasePreparation.parse(
    await request("/databases/preparations", "POST", {
      projectId: project.id,
      environmentId,
      expectedProjectRevision: project.revision,
      expectedEnvironmentRevision: environmentRevision,
      profile: {
        engine: "postgresql",
        majorVersion: 18,
        cpuMilliCores: 500,
        memoryMiB: 256,
        dataGiB: 1,
        walGiB: 1,
        temporaryMiB: 16,
        maxConnections: 40,
      },
    }),
  );
  console.info(`FIXTURE APPLICATION ${preparation.allocationId} DATABASE ${database.allocationId}`);
  const path = "/infrastructure/cell-provisioning";
  const detail = `${path}/${preparation.allocationId}`;
  const input = {
    application: { preparationId: preparation.id, expectedHash: preparation.hash },
    database: { preparationId: database.id, expectedHash: database.hash },
    backend: {
      expectedRevision: 0,
      expectedProjectRevision: project.revision,
      expectedEnvironmentRevision: environmentRevision,
      configuration: {
        enabled: true,
        registrationEnabled: true,
        allowedOrigins: [origin],
        maxFileMiB: 1,
        storageMiB: 8,
        maxFiles: 50,
        eventRetention: 100,
      },
    },
    job: {
      expectedEnvironmentRevision: environmentRevision,
      name: "archive",
      handler: "application.archive",
      trigger: { kind: "event", eventType: "file.created" },
      effectPolicy: "idempotent",
      limits: { maxConcurrent: 1, maxAttempts: 2, timeoutSeconds: 30, retentionDays: 1 },
    },
  };
  const check = async (state: string, errorCode: string | null = null) => {
    const result = CellProvision.parse(await request(detail));
    if (result.state !== state || result.errorCode !== errorCode)
      throw new Error(`Cell expected ${state}, got ${result.state} (${result.errorCode})`);
  };
  const tick = async () => {
    if (!(await engine.foundation.tick("dedicated-composed-cell-proof")))
      throw new Error("The Foundation worker found no queued operation");
  };
  const children = async () => {
    const db = DatabaseOverview.parse(await request("/databases")).allocations;
    const docker = await request<{
      allocations: { id: string; state: string; reason: string | null }[];
    }>("/infrastructure");
    const dbCell = db.find((item) => item.id === database.allocationId);
    const appCell = docker.allocations.find((item) => item.id === preparation.allocationId);
    if (dbCell?.state !== "ready" || appCell?.state !== "verified")
      throw new Error(
        `Provider state database=${dbCell?.state}/${dbCell?.reason} application=${appCell?.state}/${appCell?.reason}`,
      );
    if (db.length !== 1 || docker.allocations.length !== 1)
      throw new Error("Unexpected duplicate cell");
    return dbCell.generation;
  };
  const key = randomUUID();
  await request(path, "POST", input, key);
  await request(path, "POST", input, key);
  await check("queued");
  await tick();
  await tick();
  const generation = await children();
  await engine.cells.reconcile();
  await check("interrupted", "RUNTIME_ACTIVATION_FAILED");
  console.info("PASS API reported a bootstrap failure after real PostgreSQL and runsc allocation");
  await engine.cells.reconcile();
  await check("ready");
  if ((await children()) !== generation) throw new Error("Activation retry replaced the database");
  const headers = {
    origin,
    "X-Godseye-Project": project.id,
    "X-Godseye-Environment": environmentId,
    "content-type": "application/json",
  };
  const signup = await fetch(`${origin}/api/app/v1/auth/sign-up/email`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Disposable user",
      email: "fixture@example.test",
      password: `Disposable-${randomUUID()}!`,
    }),
  });
  if (!signup.ok) throw new Error(`Application signup failed (${signup.status})`);
  const account = (await signup.json()) as { user: { id: string } };
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  if (!account.user?.id || !cookie)
    throw new Error("Application signup did not yield an identity session");
  console.info("PASS application identity created through the cell API on PostgreSQL");
  const bytes = Buffer.from("Disposable archive proof");
  const fileApi = `${origin}/api/app/v1/files`;
  const postFile = async (url: string, input: unknown, key: string) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { ...headers, cookie, "Idempotency-Key": key },
      body: JSON.stringify(input),
    });
    if (!response.ok) throw new Error(`File operation failed (${response.status})`);
    return FileView.parse(await response.json());
  };
  const upload = await postFile(
    fileApi,
    {
      name: "proof.txt",
      contentType: "text/plain",
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    randomUUID(),
  );
  const chunk = await fetch(`${fileApi}/${upload.id}/content`, {
    method: "PUT",
    headers: {
      ...headers,
      cookie,
      "content-type": "application/octet-stream",
      "Upload-Offset": "0",
      "If-Match": String(upload.revision),
    },
    body: bytes,
  });
  if (!chunk.ok) throw new Error(`File chunk failed (${chunk.status})`);
  const appended = FileView.parse(await chunk.json());
  const complete = `${fileApi}/${upload.id}/complete`;
  const completionKey = randomUUID();
  await postFile(complete, { expectedRevision: appended.revision }, completionKey);
  await postFile(complete, { expectedRevision: appended.revision }, completionKey);
  const deadline = Date.now() + 30000;
  let archiveRun: string | undefined;
  do {
    await engine.jobs.tick();
    await engine.foundation.tick("dedicated-composed-cell-job");
    const jobs = await request<{ runs: { id: string; state: string }[] }>("/jobs");
    archiveRun = jobs.runs.find((run) => run.state === "succeeded")?.id;
    if (archiveRun) break;
    await delay(300);
  } while (Date.now() < deadline);
  if (!archiveRun)
    throw new Error("Inngest did not deliver a real application event to the archive worker");
  console.info("PASS application event traversed Inngest and the scoped archive job succeeded");
  await delay(1500);
  const transition = async (action: string, state: string, dispatch: boolean) => {
    const replayKey = randomUUID();
    await request(`${detail}/lifecycle`, "POST", { action }, replayKey);
    if (dispatch) await tick();
    await engine.cells.reconcile();
    const db = DatabaseOverview.parse(await request("/databases")).allocations.find(
      (allocation) => allocation.id === database.allocationId,
    );
    const expected = action === "resume" ? "ready" : "suspended";
    if (db?.state !== expected)
      throw new Error(`Database expected ${expected}, got ${db?.state} (${db?.reason})`);
    await check(state);
    await request(`${detail}/lifecycle`, "POST", { action }, replayKey);
  };
  await transition("stop", "stopped", true);
  await transition("resume", "ready", true);
  const session = await fetch(`${origin}/api/app/v1/auth/get-session`, {
    headers: { ...headers, cookie },
  });
  const sessionBody = (await session.json()) as { user?: { id: string } } | null;
  if (!session.ok || sessionBody?.user?.id !== account.user.id)
    throw new Error("Application identity did not survive the stop and resume");
  console.info(
    "PASS API stop and resume preserved the PostgreSQL identity and restarted the worker",
  );
  await transition("stop", "stopped", true);
  await transition("release", "released", false);
  console.info("PASS API released runsc resources and retained PostgreSQL suspended");
}

void proof().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Dedicated cell API proof failed");
  process.exitCode = 1;
});
