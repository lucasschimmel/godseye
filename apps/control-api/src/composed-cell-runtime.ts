import type { LocalApplicationOptions } from "@godseye/app-backend";
import type { InfrastructureEngine } from "@godseye/core";
import { type Store, schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import type { CellRuntimeProvider } from "../../../packages/core/src/cell-provisioning.js";
import type { DatabaseProviderScope } from "../../../packages/core/src/database-provider.js";
import {
  compiledDatabase,
  databasePreparationFor,
} from "../../../packages/core/src/database-state.js";
import type { configuredCellProviders } from "./cell-providers.js";
import { applicationJobHandlers, prepareLocalJobCells } from "./inngest-runtime.js";
import {
  isInngestCell,
  isNativeCell,
  type LocalJobCell,
  parseComposedCells,
} from "./job-cells-config.js";
import { readPrivateJson } from "./private-json.js";

type Cells = NonNullable<ReturnType<typeof configuredCellProviders>>;
type Running = Awaited<ReturnType<typeof prepareLocalJobCells>>;
type Scope = Parameters<CellRuntimeProvider["ensure"]>[0];

export function createComposedCellRuntime(options: {
  store: Store;
  rootDirectory: string;
  stateDirectory: string;
  cells: LocalJobCell[];
  readCells?: () => LocalJobCell[];
  postgres: Cells["applicationPostgres"];
  signal: AbortSignal;
  applicationRoutes?: LocalApplicationOptions["routes"];
}) {
  const running = new Map<string, { allocation: string; runtime: Running }>();
  const cells = options.readCells ?? (() => options.cells);
  let infrastructure: InfrastructureEngine | undefined;
  const runtime: CellRuntimeProvider = {
    async available(scope) {
      return cells().some(
        (cell) => cell.projectId === scope.projectId && cell.environmentId === scope.environmentId,
      );
    },
    async stop(environmentId) {
      const known = running.get(environmentId);
      if (!known) return;
      await known.runtime.close();
      running.delete(environmentId);
    },
    async ensure(scope: Scope) {
      const config = cells().find(
        (cell) => cell.projectId === scope.projectId && cell.environmentId === scope.environmentId,
      );
      if (!config || !infrastructure || options.signal.aborted)
        throw new Error("Composed runtime is unavailable");
      const [database] = await options.store.db
        .select()
        .from(schema.databaseAllocations)
        .where(eq(schema.databaseAllocations.id, scope.databaseAllocationId));
      const [job] = await options.store.db
        .select()
        .from(schema.jobDefinitions)
        .where(eq(schema.jobDefinitions.id, scope.jobId));
      const [backend] = await options.store.db
        .select()
        .from(schema.backendConfigurations)
        .where(eq(schema.backendConfigurations.environmentId, scope.environmentId));
      if (
        !database?.verifiedScope ||
        database.state !== "ready" ||
        database.projectId !== scope.projectId ||
        database.environmentId !== scope.environmentId ||
        !job ||
        job.projectId !== scope.projectId ||
        job.environmentId !== scope.environmentId ||
        job.handler !== "application.archive" ||
        backend?.revision !== scope.backendRevision ||
        !backend.configuration.enabled
      )
        throw new Error("Exact database, application and job preparations are required");
      const known = running.get(scope.environmentId);
      if (known) {
        if (known.allocation !== scope.id)
          throw new Error("Foreign application runtime is already active");
        return known.runtime.evidence(scope.environmentId);
      }
      const preparation = await databasePreparationFor(options.store.db, database.preparationId);
      const postgres = await options.postgres(
        database.verifiedScope as unknown as DatabaseProviderScope,
        compiledDatabase(preparation),
      );
      const child = await prepareLocalJobCells({
        store: options.store,
        rootDirectory: options.rootDirectory,
        stateDirectory: options.stateDirectory,
        cells: [config],
        postgres,
        applicationRoutes: options.applicationRoutes,
      });
      child.bind(infrastructure);
      let failed = false;
      try {
        await child.start({
          signal: options.signal,
          onFailure: () => {
            failed = true;
            running.delete(scope.environmentId);
            void child.close().catch(() => console.error("Composed cell runtime cleanup failed"));
          },
        });
        if (failed) throw new Error("Composed cell runtime failed during startup");
        const proof = child.evidence(scope.environmentId);
        running.set(scope.environmentId, { allocation: scope.id, runtime: child });
        return proof;
      } catch (error) {
        await child.close();
        throw error;
      }
    },
  };
  return {
    runtime,
    jobs: {
      handlers: applicationJobHandlers,
      /** `app.<name>` bridges live in the running child of that environment only. */
      handlerResolver: (name: string, environmentId: string) =>
        running.get(environmentId)?.runtime.jobs.handlerResolver?.(name, environmentId),
      inngestEnvironmentIds: new Set(
        options.cells.filter(isInngestCell).map((cell) => cell.environmentId),
      ),
      nativeEnvironmentIds: new Set(
        options.cells.filter(isNativeCell).map((cell) => cell.environmentId),
      ),
      applicationEventLoader: (
        ...args: Parameters<NonNullable<Running["jobs"]["applicationEventLoader"]>>
      ) =>
        running.get(args[0].environmentId)?.runtime.jobs.applicationEventLoader?.(...args) ??
        Promise.resolve(undefined),
    },
    /** Worker credential of the environment's running child; undefined while none runs. */
    jobWorkerToken(environmentId: string): string | undefined {
      return running.get(environmentId)?.runtime.jobWorkerToken(environmentId);
    },
    bind(engine: InfrastructureEngine) {
      infrastructure = engine;
    },
    async close() {
      const children = [...running.values()];
      running.clear();
      await Promise.all(children.map((child) => child.runtime.close()));
    },
  };
}

export function configuredComposedCells(
  env: NodeJS.ProcessEnv,
  options: Omit<Parameters<typeof createComposedCellRuntime>[0], "postgres" | "cells"> & {
    postgres?: Cells["applicationPostgres"];
    reservedPorts: number[];
    reservedEnvironments: ReadonlySet<string>;
  },
) {
  const file = env.GODSEYE_COMPOSED_CELLS_FILE;
  if (!file) return undefined;
  if (!options.postgres) throw new Error("Composed cells require a private PostgreSQL provider");
  const readCells = () => {
    const cells = parseComposedCells(JSON.stringify(readPrivateJson(file)), options.reservedPorts);
    if (cells.some((cell) => options.reservedEnvironments.has(cell.environmentId)))
      throw new Error(
        "Composed cells cannot share an environment with the static application runtime",
      );
    return cells;
  };
  return createComposedCellRuntime({
    ...options,
    cells: readCells(),
    readCells,
    postgres: options.postgres,
  });
}
