import { once } from "node:events";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  ApplicationError,
  type LocalApplicationOptions,
  openLocalApplication,
} from "@godseye/app-backend";
import { APPLICATION_JOB_HANDLER_PREFIX } from "@godseye/contracts";
import {
  type ApplicationTaskBroker,
  applicationLifecycleGuard,
  backendConfiguration,
  type CellJobTransport,
  createApplicationTaskBroker,
  createInngestCell,
  createNativeCell,
  type InfrastructureEngine,
  type JobOptions,
} from "@godseye/core";
import { type Store, schema } from "@godseye/store";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import type { LocalInngestCell } from "./inngest-config.js";
import { openLocalInngestMaterial, startNativeInngest } from "./inngest-native.js";
import {
  isInngestCell,
  isNativeCell,
  type LocalJobCell,
  parseJobCells,
} from "./job-cells-config.js";

type InngestMaterial = Awaited<ReturnType<typeof openLocalInngestMaterial>>;
interface PreparedCell {
  config: LocalJobCell;
  backend: Awaited<ReturnType<typeof openLocalApplication>>;
  directory: string;
  /** Present only for Inngest cells; native cells hold no engine keys. */
  material?: InngestMaterial;
  integration?: { transport: CellJobTransport };
  /** Inngest cells are live only once their native engine started; native cells need none. */
  engineReady: boolean;
}
const environmentIds = (cells: PreparedCell[], match: (cell: LocalJobCell) => boolean) => {
  const ids = cells.filter(({ config }) => match(config)).map(({ config }) => config.environmentId);
  return ids.length ? new Set(ids) : undefined;
};
export const applicationJobHandlers: NonNullable<JobOptions["handlers"]> = new Map([
  [
    "application.archive",
    {
      async execute(context) {
        return context.event
          ? { status: "succeeded", evidenceRef: `application-event:${context.event.id}` }
          : { status: "failed", evidenceRef: "application:event-missing" };
      },
    },
  ],
]);
interface LocalCellsOptions<Cell> {
  store: Store;
  rootDirectory: string;
  stateDirectory: string;
  cells: Cell[];
  applicationRoutes?: LocalApplicationOptions["routes"];
  postgres?: LocalApplicationOptions["postgres"];
}
/** Inngest-only composition kept for the composed-cell runtime and existing callers. */
export function prepareLocalInngest(options: LocalCellsOptions<LocalInngestCell>) {
  return prepareLocalJobCells({
    ...options,
    cells: options.cells.map((cell) => ({ ...cell, engine: "inngest" as const })),
  });
}
/**
 * Local composition attached to the real owner Store; it never creates owner accounts or projects.
 * Each cell runs exactly one engine: `native` (Foundation cron claim + direct event admission) or
 * `inngest` (private native Inngest server + signed SDK worker).
 */
export async function prepareLocalJobCells(options: LocalCellsOptions<LocalJobCell>) {
  const cells = parseJobCells(JSON.stringify(options.cells));
  const rootDirectory = resolve(options.rootDirectory),
    stateDirectory = resolve(options.stateDirectory);
  const prepared: PreparedCell[] = [];
  const listeners: ReturnType<typeof serve>[] = [];
  const engines: Awaited<ReturnType<typeof startNativeInngest>>[] = [];
  const pumps: Promise<void>[] = [];
  const abort = new AbortController();
  /** One in-memory worker task broker per cell (ADR-032), keyed by environment id. */
  const brokers = new Map<string, ApplicationTaskBroker>();
  let infrastructure: InfrastructureEngine | undefined;
  let closing: Promise<void> | undefined;
  let started = false;
  const close = () => {
    closing ??= (async () => {
      abort.abort();
      for (const broker of brokers.values()) broker.close();
      const outcomes = await Promise.allSettled(engines.map((engine) => engine.close()));
      outcomes.push(
        ...(await Promise.allSettled(
          listeners.map(async (server) => {
            if ("closeAllConnections" in server) server.closeAllConnections();
            await new Promise<void>((done) => server.close(() => done()));
          }),
        )),
      );
      outcomes.push(...(await Promise.allSettled(pumps)));
      outcomes.push(...(await Promise.allSettled(prepared.map((cell) => cell.backend.close()))));
      if (outcomes.some((outcome) => outcome.status === "rejected"))
        throw new Error("Local Inngest cleanup reported a worker or storage failure");
    })();
    return closing;
  };
  try {
    const configurations = new Map<string, Awaited<ReturnType<typeof backendConfiguration>>>();
    for (const config of cells) {
      const [environment] = await options.store.db
        .select()
        .from(schema.environments)
        .where(eq(schema.environments.id, config.environmentId));
      if (!environment || environment.projectId !== config.projectId)
        throw new Error("Local Inngest scope must be an existing owner project environment");
      const configuration = await backendConfiguration(
        options.store,
        { id: "local-inngest-runtime", kind: "owner", projectIds: [] },
        config.projectId,
        config.environmentId,
      );
      if (configuration.state !== "prepared" || !configuration.configuration?.enabled)
        throw new Error(
          "Enable and confirm the existing owner backend configuration before connecting its local Inngest cell",
        );
      configurations.set(config.environmentId, configuration);
    }
    for (const config of cells) {
      const configuration = configurations.get(config.environmentId);
      if (!configuration?.configuration)
        throw new Error("Prepared application configuration disappeared");
      const settings = configuration.configuration;
      const lifecycle = applicationLifecycleGuard(options.store, {
        projectId: config.projectId,
        environmentId: config.environmentId,
        configurationRevision: configuration.revision,
      });
      const directory = resolve(
        stateDirectory,
        isNativeCell(config) ? "jobs" : "inngest",
        config.projectId,
        config.environmentId,
      );
      const material = isInngestCell(config)
        ? await openLocalInngestMaterial(directory)
        : undefined;
      let cell: PreparedCell | undefined;
      const broker = createApplicationTaskBroker();
      brokers.set(config.environmentId, broker);
      const backend = await openLocalApplication({
        directory: resolve(rootDirectory, "applications", config.projectId, config.environmentId),
        scope: { projectId: config.projectId, environmentId: config.environmentId },
        postgres: options.postgres,
        baseUrl: `http://127.0.0.1:${config.applicationPort}`,
        trustedOrigins: settings.allowedOrigins,
        registrationEnabled: settings.registrationEnabled,
        limits: {
          objectBytes: settings.maxFileMiB * 1024 * 1024,
          storageBytes: settings.storageMiB * 1024 * 1024,
          maxFiles: settings.maxFiles,
          eventRetention: settings.eventRetention,
        },
        lifecycle,
        jobs: {
          transport: {
            send: (event, signal) => {
              if (!cell?.integration) throw new Error("Local job cell integration is not bound");
              return cell.integration.transport.send(event, signal);
            },
            settled: (event, signal) =>
              cell?.integration
                ? cell.integration.transport.settled(event, signal)
                : Promise.resolve(false),
          },
        },
        jobWorker: broker,
        routes: options.applicationRoutes,
      });
      cell = { config, backend, directory, material, engineReady: isNativeCell(config) };
      prepared.push(cell);
    }
    const authorities = prepared.flatMap(({ material }) =>
      material ? [material.event, material.signing] : [],
    );
    if (new Set(authorities).size !== authorities.length)
      throw new Error("Local Inngest cells cannot reuse engine authority material");
  } catch (error) {
    await close();
    throw error;
  }
  const jobs: Partial<Omit<JobOptions, "now">> = prepared.length
    ? {
        inngestEnvironmentIds: environmentIds(prepared, isInngestCell),
        nativeEnvironmentIds: environmentIds(prepared, isNativeCell),
        applicationEventLoader: async (authority, id) => {
          const cell = prepared.find(
            ({ config, backend }) =>
              config.projectId === authority.projectId &&
              config.environmentId === authority.environmentId &&
              backend.state.store.id === authority.producerId,
          );
          return cell?.backend.readJobEvent(id);
        },
        handlers: applicationJobHandlers,
        handlerResolver: (name, environmentId) =>
          name.startsWith(APPLICATION_JOB_HANDLER_PREFIX)
            ? brokers.get(environmentId)?.handler
            : undefined,
      }
    : {};
  return {
    jobs,
    /** Worker credential the delivery runtime hands to the cell's process; never log or return it. */
    jobWorkerToken(environmentId: string) {
      const cell = prepared.find(({ config }) => config.environmentId === environmentId);
      if (!cell || closing) throw new Error("Application job cell is unavailable");
      return cell.backend.jobWorkerToken();
    },
    /** Worker announcements of a cell, for console diagnostics. */
    jobWorkers(environmentId: string) {
      return brokers.get(environmentId)?.announced() ?? [];
    },
    evidence(environmentId: string) {
      const cell = prepared.find(({ config }) => config.environmentId === environmentId);
      if (
        !started ||
        closing ||
        !cell?.integration ||
        !cell.backend.state.store.healthy ||
        !cell.engineReady
      )
        throw new Error("Application identity or job cell runtime is unavailable");
      return {
        identity: cell.backend.state.store.id,
        jobs: `${cell.config.engine}:${cell.config.environmentId}`,
      };
    },
    bind(engine: InfrastructureEngine) {
      if (infrastructure || started || closing)
        throw new Error("Local Inngest is already bound or closed");
      infrastructure = engine;
    },
    async start(input: { signal: AbortSignal; onFailure(): void }) {
      if (!infrastructure || started || closing)
        throw new Error("Bind the local Inngest runtime exactly once before startup");
      started = true;
      const stop = () => {
        void close().catch(input.onFailure);
      };
      input.signal.addEventListener("abort", stop, { once: true });
      if (input.signal.aborted) {
        await close();
        throw new Error("Local Inngest startup was cancelled");
      }
      try {
        const definitions = (
          await infrastructure.jobs.overview({
            id: "local-inngest-runtime",
            kind: "owner",
            projectIds: [],
          })
        ).definitions;
        for (const cell of prepared) {
          if (abort.signal.aborted) throw new Error("Local Inngest startup was cancelled");
          const authority = {
            projectId: cell.config.projectId,
            environmentId: cell.config.environmentId,
            producerId: cell.backend.state.store.id,
          };
          const listen = async (fetch: Parameters<typeof serve>[0]["fetch"], port: number) => {
            const server = serve({ fetch, port, hostname: "127.0.0.1" });
            listeners.push(server);
            server.once("error", input.onFailure);
            if (!server.listening) await once(server, "listening");
          };
          const config = cell.config;
          if (isNativeCell(config)) {
            // Native: cron fires are claimed by the Foundation scheduler; events are admitted directly.
            cell.integration = createNativeCell({ authority, jobs: infrastructure.jobs });
            await listen(cell.backend.app.fetch, config.applicationPort);
          } else {
            if (!cell.material) throw new Error("Local Inngest material is missing");
            const sdkUrl = `http://127.0.0.1:${config.workerPort}/api/inngest`;
            const integration = createInngestCell({
              id: `ge-${config.environmentId}`,
              authority,
              jobs: infrastructure.jobs,
              baseUrl: `http://127.0.0.1:${config.enginePort}`,
              sdkUrl,
              eventKey: cell.material.event,
              signingKey: cell.material.signing,
              cronDefinitions: definitions.filter(
                (definition) =>
                  definition.environmentId === config.environmentId &&
                  definition.trigger.kind === "cron",
              ),
            });
            cell.integration = integration;
            await listen(integration.app.fetch, config.workerPort);
            await listen(cell.backend.app.fetch, config.applicationPort);
            const native = await startNativeInngest({
              cell: config,
              directory: join(cell.directory, "engine"),
              sdkUrl,
              material: cell.material,
              onFailure: input.onFailure,
            });
            if (abort.signal.aborted) {
              await native.close();
              throw new Error("Local Inngest startup was cancelled");
            }
            engines.push(native);
            cell.engineReady = true;
          }
          const pump = (async () => {
            while (!abort.signal.aborted) {
              try {
                await cell.backend.flushJobs({ signal: abort.signal });
              } catch (error) {
                // Owner lifecycle changes park this producer; they are not controller failures.
                if (
                  !(error instanceof ApplicationError && error.code === "APPLICATION_UNAVAILABLE")
                )
                  throw error;
              }
              try {
                await wait(1000, undefined, { signal: abort.signal });
              } catch (error) {
                if (!(error instanceof Error && error.name === "AbortError")) throw error;
              }
            }
          })();
          pumps.push(pump);
          void pump.catch(input.onFailure);
        }
        if (abort.signal.aborted) throw new Error("Local Inngest startup was cancelled");
      } catch (error) {
        await close();
        throw error;
      }
    },
    close,
  };
}
