import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { ApplicationJobEnvelope } from "@godseye/contracts";
import {
  backendConfiguration,
  InfrastructureEngine,
  JOBS_ADAPTER_ID,
  type JobHandler,
  type OutboxSender,
  runFoundationWorker,
  runJobScheduler,
  write,
} from "@godseye/core";
import { type Store, schema } from "@godseye/store";
import { eq, sql } from "drizzle-orm";
import { acquireInstance, privateDirectory } from "../../control-api/src/identity/runtime.js";
import type { LocalInngestCell } from "../../control-api/src/inngest-config.js";
import { openLocalInngestMaterial } from "../../control-api/src/inngest-native.js";
import {
  isInngestCell,
  isNativeCell,
  type LocalJobCell,
} from "../../control-api/src/job-cells-config.js";
import { createCellBroker } from "./broker.js";
import { readCellDefinitions, reconcileCellCatalog } from "./catalog.js";
import { startWorkerChild, type WorkerChild } from "./child.js";
import {
  type ExternalStorage,
  normalizeAutonomousCells,
  validateExternalStorage,
} from "./config.js";
import { runNativeMaintenance } from "./maintenance.js";
import {
  type CellMaterial,
  cellWorkerSettings,
  type PreparedCell,
  registerProxiedHandlers,
  startCellEngine,
} from "./runtime-cells.js";
import { registerWorkerSenders } from "./senders.js";
import { inspectWorkflowStorage } from "./storage.js";

/** Platform maintenance: an independent Inngest cell (legacy shape) or the supervisor's own timer. */
export type AutonomousPlatform =
  | { engine?: "inngest"; cell: LocalInngestCell; storage: ExternalStorage }
  | { engine: "native"; intervalMs?: number };
const isInngestPlatform = (
  platform: AutonomousPlatform | undefined,
): platform is Extract<AutonomousPlatform, { cell: LocalInngestCell }> =>
  !!platform && platform.engine !== "native";
const reader = { id: "autonomous-job-supervisor", kind: "owner" as const, projectIds: [] };
const environmentIds = (cells: LocalJobCell[], match: (cell: LocalJobCell) => boolean) =>
  new Set(cells.filter(match).map((cell) => cell.environmentId));
/** Independent trusted supervisor; application code and private payloads execute in cell children. */
export async function prepareAutonomousJobs(options: {
  store: Store;
  rootDirectory: string;
  stateDirectory: string;
  /** Cells without `engine` are legacy Inngest cells. */
  cells: (LocalJobCell | LocalInngestCell)[];
  /** Exactly one binding per Inngest cell (and Inngest platform); native cells take none. */
  storage: ExternalStorage[];
  workerModule?: string;
  controlDatabaseUrl?: string;
  platform?: AutonomousPlatform;
}) {
  if (options.store.driver !== "postgres" || !options.store.lockRuntime)
    throw new Error("Autonomous workers require the shared PostgreSQL control journal");
  const inngestPlatform = isInngestPlatform(options.platform) ? options.platform : undefined;
  const allCells = normalizeAutonomousCells([
    ...options.cells,
    ...(inngestPlatform ? [inngestPlatform.cell] : []),
  ]);
  const cells = allCells.slice(0, options.cells.length);
  if (!cells.length || (options.workerModule && !isAbsolute(options.workerModule)))
    throw new Error(
      "Explicit application cells and an absolute trusted worker module are required",
    );
  const bindings = [...options.storage, ...(inngestPlatform ? [inngestPlatform.storage] : [])];
  const storage = bindings.length
    ? validateExternalStorage(bindings, options.controlDatabaseUrl)
    : [];
  const workflowCells = allCells.filter(isInngestCell);
  /** Application cells whose cron catalog is mirrored into an Inngest SDK worker. */
  const catalogCells = cells.filter(isInngestCell);
  if (
    storage.length !== workflowCells.length ||
    workflowCells.some(
      (cell) =>
        !storage.some(
          (binding) =>
            binding.projectId === cell.projectId && binding.environmentId === cell.environmentId,
        ),
    )
  )
    throw new Error(
      "Every autonomous cell requires its exact independent external storage binding",
    );
  const stateDirectory = resolve(options.stateDirectory, "jobs-runtime");
  await privateDirectory(stateDirectory);
  const abort = new AbortController();
  let lockFailure = () => {
    abort.abort();
  };
  const releaseDatabase = await options.store.lockRuntime("godseye:autonomous-jobs", () =>
    lockFailure(),
  );
  let release: Awaited<ReturnType<typeof acquireInstance>>;
  try {
    release = await acquireInstance(stateDirectory);
  } catch (error) {
    await releaseDatabase();
    throw error;
  }
  const pumps: Promise<void>[] = [];
  // Shared by reference with the job engine: child-reported handlers become schedulable here.
  const handlers = new Map<string, JobHandler>();
  const senders = new Map<string, OutboxSender>();
  const prepared: PreparedCell[] = [];
  let platform:
    | { config: LocalInngestCell; directory: string; material: CellMaterial; worker?: WorkerChild }
    | undefined;
  let started = false,
    closing: Promise<void> | undefined;
  const infrastructure = new InfrastructureEngine(options.store, {
    foundationConsumer: {
      adapterIds: new Set([JOBS_ADAPTER_ID]),
      environmentIds: new Set(cells.map((cell) => cell.environmentId)),
    },
    jobs: {
      handlers,
      senders,
      managedEnvironmentIds: new Set(cells.map((cell) => cell.environmentId)),
      // Each cell has exactly one calendar: Inngest cron functions, or the Foundation cron claim.
      inngestEnvironmentIds: environmentIds(cells, isInngestCell),
      nativeEnvironmentIds: environmentIds(cells, isNativeCell),
      applicationEventLoader: async (authority, id) => {
        const cell = prepared.find(
          ({ config, worker }) =>
            config.projectId === authority.projectId &&
            config.environmentId === authority.environmentId &&
            worker?.producerId === authority.producerId,
        );
        const raw = await cell?.worker?.peer.request("read-event", id);
        return raw ? ApplicationJobEnvelope.parse(raw) : undefined;
      },
    },
  });
  const close = () => {
    closing ??= (async () => {
      abort.abort();
      const outcomes = await Promise.allSettled(prepared.map((cell) => cell.worker?.close()));
      if (platform?.worker) outcomes.push(...(await Promise.allSettled([platform.worker.close()])));
      outcomes.push(...(await Promise.allSettled(pumps)));
      try {
        await release();
      } catch (error) {
        outcomes.push({ status: "rejected", reason: error });
      }
      try {
        await releaseDatabase();
      } catch (error) {
        outcomes.push({ status: "rejected", reason: error });
      }
      if (outcomes.some((outcome) => outcome.status === "rejected"))
        throw new Error("Autonomous runtime cleanup failed; authority is stopped");
    })();
    return closing;
  };
  try {
    for (const config of cells) {
      const [environment] = await options.store.db
        .select()
        .from(schema.environments)
        .where(eq(schema.environments.id, config.environmentId));
      if (!environment || environment.projectId !== config.projectId)
        throw new Error("Autonomous runtime must bind an existing owner cell");
      const configuration = await backendConfiguration(
        options.store,
        reader,
        config.projectId,
        config.environmentId,
      );
      if (configuration.state !== "prepared" || !configuration.configuration?.enabled)
        throw new Error("Enable and confirm current backend settings before autonomous connection");
      // Native cells hold no engine state or keys; only Inngest cells open private material.
      const directory = isInngestCell(config)
        ? resolve(options.stateDirectory, "inngest", config.projectId, config.environmentId)
        : undefined;
      const material = directory ? await openLocalInngestMaterial(directory) : undefined;
      prepared.push({
        config,
        settings: configuration.configuration,
        ...(directory && material ? { directory, material } : {}),
        broker: createCellBroker(
          options.store,
          config,
          configuration.revision,
          () => !abort.signal.aborted,
        ),
      });
    }
    const material = prepared.flatMap((cell) =>
      cell.material ? [cell.material.event, cell.material.signing] : [],
    );
    if (inngestPlatform) {
      const config = inngestPlatform.cell;
      const [existing] = await options.store.db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, config.projectId));
      if (existing || cells.some((cell) => cell.projectId === config.projectId))
        throw new Error("Platform scope must be distinct from application projects");
      const directory = resolve(options.stateDirectory, "inngest", "platform");
      platform = { config, directory, material: await openLocalInngestMaterial(directory) };
      material.push(platform.material.event, platform.material.signing);
    }
    if (new Set(material).size !== material.length)
      throw new Error("Autonomous cells cannot reuse private authority material");
  } catch (error) {
    await close();
    throw error;
  }
  return {
    infrastructure,
    cells: prepared.map((cell) => ({ ...cell.config })),
    platform: platform ? { ...platform.config } : null,
    /** Who reconciles expired Foundation leases: the platform Inngest cron, the supervisor, or none. */
    maintenance: inngestPlatform
      ? ("inngest" as const)
      : options.platform
        ? ("native" as const)
        : ("none" as const),
    async start(input: { signal: AbortSignal; onFailure(): void }) {
      if (started || closing) throw new Error("Autonomous runtime may start exactly once");
      started = true;
      let failed = false;
      const fail = () => {
        if (!failed && !abort.signal.aborted) {
          failed = true;
          input.onFailure();
          void close().catch(input.onFailure);
        }
      };
      lockFailure = () => {
        abort.abort();
        input.onFailure();
        void close().catch(input.onFailure);
      };
      const onAbort = () => {
        void close().catch(input.onFailure);
      };
      input.signal.addEventListener("abort", onAbort, { once: true });
      if (input.signal.aborted || abort.signal.aborted) {
        await close();
        throw new Error("Autonomous runtime startup cancelled");
      }
      try {
        const identities = new Set<string>();
        const ownerIdentity = (
          await options.store.db.execute(
            sql`SELECT current_database() AS database, inet_server_port() AS port`,
          )
        ).rows[0];
        for (const binding of storage) {
          const proof = await inspectWorkflowStorage(binding);
          if (
            ownerIdentity?.database === proof.database &&
            Number(ownerIdentity.port) === proof.postgresPort
          )
            throw new Error("Workflow storage cannot be the owner control journal");
          if (identities.has(proof.redisInstanceId))
            throw new Error("Independent cell Redis bindings resolve to the same instance");
          identities.add(proof.redisInstanceId);
        }
        const definitions = await readCellDefinitions(options.store, catalogCells);
        for (const cell of prepared) {
          cell.worker = await startWorkerChild(
            cellWorkerSettings(cell, options.rootDirectory, options.workerModule),
            { onRequest: cell.broker.onRequest, onFailure: fail },
          );
          cell.broker.bind(infrastructure, cell.worker);
          const descriptor = {
            environmentId: cell.config.environmentId,
            projectId: cell.config.projectId,
            handlers: cell.worker.handlers,
            updatedAt: new Date(),
          };
          await write(options.store, async (tx) => {
            await tx.insert(schema.jobWorkerBindings).values(descriptor).onConflictDoUpdate({
              target: schema.jobWorkerBindings.environmentId,
              set: descriptor,
            });
          });
          registerProxiedHandlers(cell.worker.handlers, prepared, handlers);
          registerWorkerSenders(cell, prepared, senders);
          await reconcileCellCatalog(cell, definitions, false);
          await startCellEngine(cell, storage);
          if (abort.signal.aborted || failed) throw new Error("Autonomous startup was cancelled");
        }
        if (platform && inngestPlatform) {
          const target = platform;
          target.worker = await startWorkerChild(
            {
              cell: target.config,
              directory: target.directory,
              engineDirectory: join(target.directory, "engine"),
              eventKey: target.material.event,
              signingKey: target.material.signing,
              settings: {
                allowedOrigins: [],
                registrationEnabled: false,
                maxFileMiB: 1,
                storageMiB: 1,
                maxFiles: 1,
                eventRetention: 1,
              },
            },
            {
              kind: "platform",
              onFailure: fail,
              onRequest: async (method, payload) => {
                if (method !== "maintenance" || payload !== null || abort.signal.aborted)
                  throw new Error("Platform capability refused");
                return {
                  state: "ready",
                  expiredLeases: await infrastructure.foundation.reconcileExpired(),
                  cells: cells.length,
                };
              },
            },
          );
          await target.worker.peer.request("engine-start", {
            postgresUri: inngestPlatform.storage.postgresUri,
            redisUri: inngestPlatform.storage.redisUri,
          });
        }
        if (options.platform?.engine === "native")
          pumps.push(
            runNativeMaintenance({
              signal: abort.signal,
              intervalMs: options.platform.intervalMs,
              reconcile: () => infrastructure.foundation.reconcileExpired(),
            }),
          );
        pumps.push(
          runFoundationWorker(infrastructure.foundation, {
            workerId: `jobs-supervisor-${process.pid}`,
            signal: abort.signal,
          }),
        );
        pumps.push(runJobScheduler(infrastructure.jobs, { signal: abort.signal }));
        if (catalogCells.length)
          pumps.push(
            (async () => {
              while (!abort.signal.aborted) {
                const definitions = await readCellDefinitions(options.store, catalogCells);
                for (const cell of prepared) await reconcileCellCatalog(cell, definitions, true);
                try {
                  await wait(1000, undefined, { signal: abort.signal });
                } catch (error) {
                  if (!(error instanceof Error && error.name === "AbortError")) throw error;
                }
              }
            })(),
          );
        for (const pump of pumps) void pump.catch(fail);
      } catch (error) {
        await close();
        throw error;
      }
    },
    close,
  };
}
