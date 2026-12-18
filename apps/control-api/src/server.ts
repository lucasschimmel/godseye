import {
  AesGcmSealer,
  ControlPlane,
  ciHealthFindings,
  InfrastructureEngine,
  JOBS_ADAPTER_ID,
  PlatformBuildHistory,
  PlatformBuilds,
  runDeliveryScheduler,
  runFoundationWorker,
  runJobScheduler,
  runObservabilityScheduler,
  runOrchestrationScheduler,
  runWatchScheduler,
} from "@godseye/core";
import { openStore, type Store, schema } from "@godseye/store";
import { serve } from "@hono/node-server";
import { createRuntimeAccess } from "./access-runtime.js";
import { createApp } from "./app.js";
import { configuredCellProviders } from "./cell-providers.js";
import { codingStartupOptions } from "./coding-startup.js";
import { configuredComposedCells } from "./composed-cell-runtime.js";
import { loadConfiguration } from "./config.js";
import {
  configuredPlatformBuildSource,
  configuredPlatformBuildStarter,
} from "./delivery/platform-builds-source.js";
import { configuredDelivery, configuredGithubTransports } from "./delivery/startup.js";
import { configuredDockerCells } from "./docker-cell-client.js";
import type { ManagedHermesProvider } from "./hermes-provider.js";
import { configuredHermesProvider } from "./hermes-provider-config.js";
import {
  configuredHermesToolExecutor,
  type ManagedHermesToolExecutor,
} from "./hermes-tool-executor.js";
import { createOwnerIdentity } from "./identity/index.js";
import { acquireInstance, loadIdentityMaterial, privateDirectory } from "./identity/runtime.js";
import { prepareLocalJobCells } from "./inngest-runtime.js";
import { cellPorts, isNativeCell } from "./job-cells-config.js";
import { jobsOptions } from "./jobs-fixtures.js";
import { securityStartupOptions } from "./security-startup.js";

async function start() {
  const config = loadConfiguration();
  await privateDirectory(config.stateDir);
  if (!config.databaseUrl) await privateDirectory(config.dataDir);
  const release = await acquireInstance(config.stateDir);
  const abort = new AbortController();
  let store: Store | undefined;
  let server: ReturnType<typeof serve> | undefined;
  let worker: Promise<void> | undefined;
  let deliveryWorker: Promise<void> | undefined;
  let jobsWorker: Promise<void> | undefined;
  let orchestrationWorker: Promise<void> | undefined;
  let watchWorker: Promise<void> | undefined;
  let stopObservability: (() => Promise<void>) | undefined;
  let stopping: Promise<void> | undefined;
  let inngest: Awaited<ReturnType<typeof prepareLocalJobCells>> | undefined;
  let composed: ReturnType<typeof configuredComposedCells>;
  let hermes: ManagedHermesProvider | undefined;
  let hermesTools: ManagedHermesToolExecutor | undefined;
  function stop() {
    stopping ??= (async () => {
      abort.abort();
      await stopObservability?.();
      let failed = false;
      try {
        await composed?.close();
      } catch {
        failed = true;
      }
      try {
        await inngest?.close();
      } catch {
        failed = true;
      }
      if (server) await new Promise<void>((done) => server?.close(() => done()));
      if (worker)
        await worker.catch(() => {
          failed = true;
        });
      if (deliveryWorker)
        await deliveryWorker.catch(() => {
          failed = true;
        });
      if (jobsWorker)
        await jobsWorker.catch(() => {
          failed = true;
        });
      if (orchestrationWorker)
        await orchestrationWorker.catch(() => {
          failed = true;
        });
      if (watchWorker)
        await watchWorker.catch(() => {
          failed = true;
        });
      try {
        await hermes?.close();
      } catch {
        failed = true;
      }
      try {
        await hermesTools?.close();
      } catch {
        failed = true;
      }
      try {
        await store?.close();
      } catch {
        failed = true;
      }
      try {
        await release();
      } catch {
        failed = true;
      }
      if (failed) throw new Error("Local worker or storage cleanup failed");
    })();
    return stopping;
  }
  function fail(message: string) {
    console.error(message);
    process.exitCode = 1;
    void stop().catch(() => {
      console.error("Local cleanup failed after admission stopped");
    });
  }
  try {
    const signingKey = await loadIdentityMaterial(config.identityDir);
    store = await openStore({ dataDir: config.dataDir, databaseUrl: config.databaseUrl });
    const identity = await createOwnerIdentity(store, {
      origin: config.ownerOrigin,
      signingKey,
    });
    inngest = await prepareLocalJobCells({
      store,
      rootDirectory: config.rootDir,
      stateDirectory: config.stateDir,
      cells: config.jobsDetached ? [] : config.jobCells,
    });
    const staticJobEnvironments = new Set(
      config.jobsDetached ? [] : config.jobCells.map((cell) => cell.environmentId),
    );
    const fixtures = jobsOptions(config.jobsLocalFixtures);
    hermes = configuredHermesProvider();
    hermesTools = configuredHermesToolExecutor(process.env);
    // Private per-cell PostgreSQL/pgBackRest providers; absent binding keeps everything unconfigured.
    const cells = configuredCellProviders();
    composed = configuredComposedCells(process.env, {
      store,
      rootDirectory: config.rootDir,
      stateDirectory: config.stateDir,
      postgres: cells?.applicationPostgres,
      signal: abort.signal,
      reservedEnvironments: new Set(config.jobCells.map((cell) => cell.environmentId)),
      reservedPorts: [config.apiPort, config.consolePort, ...config.jobCells.flatMap(cellPorts)],
    });
    if (composed && config.jobsDetached)
      throw new Error("Composed cells require the embedded application worker");
    if (cells) console.info("Private PostgreSQL cell providers are configured");
    if (composed) console.info("Private composed cell runtime is configured");
    // One Jenkins view feeds the console panel, the CI incident detector and the build history.
    // Starting a job uses a separate build-capable identity; without it the panel stays read-only.
    const platformBuilds = new PlatformBuilds({
      mode: config.mode === "server" ? "server" : "local",
      source: configuredPlatformBuildSource(process.env) ?? null,
      starter: configuredPlatformBuildStarter(process.env) ?? null,
    });
    const platformHistory = new PlatformBuildHistory(store, platformBuilds);
    // Read-only token for lockfile inventory; the separate write token only serves pull requests.
    const github = configuredGithubTransports(process.env);
    const projectStore = store;
    const security = await securityStartupOptions(
      config.mode,
      process.env,
      github && {
        transport: github.read,
        listProjects: () =>
          projectStore.db
            .select({ id: schema.projects.id, repository: schema.projects.repository })
            .from(schema.projects),
      },
    );
    if (security.feeds) console.info("Public vulnerability feeds are enabled for watches");
    const infrastructure = new InfrastructureEngine(store, {
      securityFeeds: security.feeds,
      watches: { inventoryCollectors: security.inventoryCollectors },
      ciHealth: async () => ciHealthFindings(await platformBuilds.observeSystem()),
      ...configuredDelivery(process.env, {
        jobWorkerToken: (environmentId) =>
          composed?.jobWorkerToken(environmentId) ??
          (staticJobEnvironments.has(environmentId)
            ? inngest?.jobWorkerToken(environmentId)
            : undefined),
      }),
      ...cells,
      cellRuntime: composed?.runtime,
      ...(await configuredDockerCells(process.env)),
      agents: { provider: hermes, toolExecutor: hermesTools },
      // Webhook targets are sealed under a key derived from the private identity material.
      notifications: { sealer: new AesGcmSealer(signingKey) },
      coding: {
        ...(await codingStartupOptions()),
        ...(github ? { github: github.write } : {}),
      },
      ...(config.jobsDetached
        ? { foundationConsumer: { excludedAdapterIds: new Set([JOBS_ADAPTER_ID]) } }
        : {}),
      jobs: {
        ...fixtures,
        ...inngest.jobs,
        handlers:
          inngest.jobs.handlers || composed
            ? new Map([
                ...(fixtures?.handlers ?? []),
                ...(inngest.jobs.handlers ?? []),
                ...(composed?.jobs.handlers ?? []),
              ])
            : fixtures?.handlers,
        handlerResolver: (name: string, environmentId: string) =>
          inngest?.jobs.handlerResolver?.(name, environmentId) ??
          composed?.jobs.handlerResolver(name, environmentId),
        inngestEnvironmentIds: new Set([
          ...(inngest.jobs.inngestEnvironmentIds ?? []),
          ...(composed?.jobs.inngestEnvironmentIds ?? []),
        ]),
        nativeEnvironmentIds: new Set([
          ...(inngest.jobs.nativeEnvironmentIds ?? []),
          ...(composed?.jobs.nativeEnvironmentIds ?? []),
        ]),
        applicationEventLoader: composed
          ? async (authority, id) =>
              (await composed?.jobs.applicationEventLoader(authority, id)) ??
              (await inngest?.jobs.applicationEventLoader?.(authority, id))
          : inngest.jobs.applicationEventLoader,
        ...(config.jobsDetached
          ? {
              detached: true,
              managedEnvironmentIds: new Set(config.jobCells.map((cell) => cell.environmentId)),
              inngestEnvironmentIds: new Set(config.inngestCells.map((cell) => cell.environmentId)),
              nativeEnvironmentIds: new Set(
                config.jobCells.filter(isNativeCell).map((cell) => cell.environmentId),
              ),
            }
          : {}),
      },
    });
    stopObservability = runObservabilityScheduler(infrastructure.observability, {
      onError: () => console.error("Local telemetry collection failed"),
      evaluate: async () => {
        const outcomes = await Promise.allSettled([
          infrastructure.incidents.evaluateSystem(),
          infrastructure.stopInactiveCells(),
          infrastructure.cells.reconcile(),
          platformHistory.record(),
        ]);
        for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
      },
      deliver: async () => {
        await infrastructure.incidents.deliver();
        await infrastructure.usage.prune();
        await platformHistory.prune();
      },
    });
    inngest.bind(infrastructure);
    composed?.bind(infrastructure);
    await inngest.start({
      signal: abort.signal,
      onFailure: () => fail("Local Inngest cell failed; stopping local admission"),
    });
    if (abort.signal.aborted) throw new Error("Local startup was cancelled");
    const engine = infrastructure.foundation;
    const broker = createRuntimeAccess(store, engine, config, signingKey);
    worker = runFoundationWorker(engine, {
      workerId: `local-controller-${process.pid}`,
      signal: abort.signal,
    });
    orchestrationWorker = runOrchestrationScheduler(infrastructure.orchestration, {
      signal: abort.signal,
    });
    watchWorker = runWatchScheduler(infrastructure.watches, { signal: abort.signal });
    deliveryWorker = runDeliveryScheduler(infrastructure.delivery, { signal: abort.signal });
    // The Foundation worker above also consumes the local.jobs adapter; the pump only schedules,
    // dispatches, settles and prunes, and starts solely when the engine is explicitly configured.
    if (!config.jobsDetached && (config.jobsLocalFixtures || config.jobCells.length || composed))
      jobsWorker = runJobScheduler(infrastructure.jobs, { signal: abort.signal });
    const app = createApp(
      new ControlPlane(store),
      config,
      identity,
      engine,
      broker,
      infrastructure,
      undefined,
      platformBuilds,
    );
    server = serve({ fetch: app.fetch, port: config.apiPort, hostname: config.host }, () => {
      console.info(
        config.mode === "server"
          ? `G.O.D.S.E.Y.E control API (server mode) on ${config.host}:${config.apiPort}; owner origin ${config.ownerOrigin} (private network only)`
          : `G.O.D.S.E.Y.E owner console: ${config.ownerOrigin} (local only)`,
      );
      console.info(
        "Initial enrollment: bun run owner:setup. Management always requires an owner passkey.",
      );
    });
    orchestrationWorker.catch(() =>
      fail("Orchestration scheduler failed; stopping local admission"),
    );
    watchWorker.catch(() => fail("Watch scheduler failed; stopping local admission"));
    worker.catch(() => fail("Control worker failed; stopping local admission"));
    deliveryWorker.catch(() => fail("Delivery scheduler failed; stopping local admission"));
    jobsWorker?.catch(() => fail("Job scheduler failed; stopping local admission"));
    server.once("error", () => fail("Local API listener failed"));
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.once(signal, () => {
        void stop().catch(() => {
          console.error("Local shutdown failed");
          process.exitCode = 1;
        });
      });
  } catch {
    await stop();
    throw new Error("Local API startup failed");
  }
}
void start().catch(() => {
  console.error(
    "Control API failed to start. Verify local configuration, private state permissions and the process lock.",
  );
  process.exitCode = 1;
});
