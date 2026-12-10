import { join, resolve } from "node:path";
import type { backendConfiguration, JobHandler, JobHandlerContext } from "@godseye/core";
import type { openLocalInngestMaterial } from "../../control-api/src/inngest-native.js";
import type { LocalJobCell } from "../../control-api/src/job-cells-config.js";
import type { createCellBroker } from "./broker.js";
import type { WorkerChild } from "./child.js";
import { type ExternalStorage, inngestCellConfig, type WorkerSettings } from "./config.js";

export type CellMaterial = Awaited<ReturnType<typeof openLocalInngestMaterial>>;
export interface PreparedCell {
  config: LocalJobCell;
  settings: NonNullable<Awaited<ReturnType<typeof backendConfiguration>>["configuration"]>;
  /** Private Inngest engine state directory and keys; native cells hold neither. */
  directory?: string;
  material?: CellMaterial;
  broker: ReturnType<typeof createCellBroker>;
  worker?: WorkerChild;
  catalog?: string;
}

/** Child bootstrap: a native cell receives only its application scope, directory and limits. */
export function cellWorkerSettings(
  cell: PreparedCell,
  rootDirectory: string,
  workerModule?: string,
): WorkerSettings {
  const base = {
    directory: resolve(
      rootDirectory,
      "applications",
      cell.config.projectId,
      cell.config.environmentId,
    ),
    ...(workerModule ? { workerModule } : {}),
    settings: {
      allowedOrigins: cell.settings.allowedOrigins,
      registrationEnabled: cell.settings.registrationEnabled,
      maxFileMiB: cell.settings.maxFileMiB,
      storageMiB: cell.settings.storageMiB,
      maxFiles: cell.settings.maxFiles,
      eventRetention: cell.settings.eventRetention,
    },
  };
  if (cell.config.engine === "native") return { ...base, cell: cell.config };
  if (!cell.material || !cell.directory) throw new Error("Inngest cell material is missing");
  return {
    ...base,
    cell: inngestCellConfig(cell.config),
    engineDirectory: join(cell.directory, "engine"),
    eventKey: cell.material.event,
    signingKey: cell.material.signing,
  };
}

/**
 * Supervisor-side handler proxies: the Foundation scheduler and dispatcher see every child-reported
 * handler name and route each execution to the broker of the context's own cell. This is what lets
 * the Foundation cron claim (`state.handlers.has`) fire native-cell definitions.
 */
export function registerProxiedHandlers(
  names: string[],
  prepared: PreparedCell[],
  handlers: Map<string, JobHandler>,
) {
  const broker = (
    scope: Pick<JobHandlerContext, "projectId" | "environmentId">,
    refusal: string,
  ) => {
    const target = prepared.find(
      ({ config }) =>
        config.projectId === scope.projectId && config.environmentId === scope.environmentId,
    );
    if (!target) throw new Error(refusal);
    return target.broker;
  };
  for (const name of names)
    if (!handlers.has(name))
      handlers.set(name, {
        execute: (context) =>
          broker(context, "Handler does not belong to a managed cell").execute(context),
        reconcile: (context) =>
          broker(context, "Probe does not belong to a managed cell").execute(context, true),
      });
}

/** Inngest cells start their private engine on bound storage; native cells start only the bridge. */
export async function startCellEngine(cell: PreparedCell, storage: ExternalStorage[]) {
  if (!cell.worker) throw new Error("Cell worker is not started");
  if (cell.config.engine === "native") {
    await cell.worker.peer.request("bridge-start", null);
    return;
  }
  const binding = storage.find((entry) => entry.environmentId === cell.config.environmentId);
  if (!binding) throw new Error("Private workflow storage binding disappeared");
  await cell.worker.peer.request("engine-start", {
    postgresUri: binding.postgresUri,
    redisUri: binding.redisUri,
  });
}
