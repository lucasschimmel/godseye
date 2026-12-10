import { resolve } from "node:path";
import { openStore, type Store } from "@godseye/store";
import { z } from "zod";
import { loadConfiguration } from "../../control-api/src/config.js";
import { isInngestCell, isNativeCell } from "../../control-api/src/job-cells-config.js";
import { readPrivateJson } from "../../control-api/src/private-json.js";
import { ExternalStorage, parsePlatformSelection } from "./config.js";
import { prepareAutonomousJobs } from "./runtime.js";

async function start() {
  if (process.argv.includes("--help")) {
    process.stdout.write(
      'Autonomous local jobs: bun run jobs:start\nRequires GODSEYE_MODE=local, GODSEYE_JOBS_RUNTIME=autonomous, GODSEYE_JOBS_CONTROL_FILE (private owner database binding), GODSEYE_JOB_CELLS (existing cells JSON, each with engine native|inngest; legacy GODSEYE_INNGEST_CELLS = all inngest), GODSEYE_JOBS_PLATFORM ({"engine":"native"} for supervisor-timed maintenance, or an independent platform Inngest cell JSON), GODSEYE_JOBS_STORAGE_FILE (private PostgreSQL/Redis bindings; required only for Inngest cells and an Inngest platform), optional GODSEYE_JOBS_WORKER_MODULE (absolute first-party module). No owner account or project is created.\n',
    );
    return;
  }
  const config = loadConfiguration();
  if (!config.jobsDetached || !config.databaseUrl || !process.env.GODSEYE_JOBS_PLATFORM)
    throw new Error("Explicit detached mode and platform maintenance selection are required");
  const selection = parsePlatformSelection(process.env.GODSEYE_JOBS_PLATFORM);
  const needsStorage = selection.engine === "inngest" || config.jobCells.some(isInngestCell);
  const storageFile = process.env.GODSEYE_JOBS_STORAGE_FILE;
  if (needsStorage && !storageFile)
    throw new Error("Inngest cells require private workflow storage bindings");
  const storage = storageFile
    ? z.array(ExternalStorage).max(21).parse(readPrivateJson(storageFile))
    : [];
  const platformStorage =
    selection.engine === "inngest"
      ? storage.find(
          (entry) =>
            entry.projectId === selection.cell.projectId &&
            entry.environmentId === selection.cell.environmentId,
        )
      : undefined;
  if (selection.engine === "inngest" && !platformStorage)
    throw new Error("Independent platform workflow storage binding is missing");
  const abort = new AbortController();
  let store: Store | undefined,
    runtime: Awaited<ReturnType<typeof prepareAutonomousJobs>> | undefined;
  let closing: Promise<void> | undefined;
  const stop = () => {
    closing ??= (async () => {
      abort.abort();
      await runtime?.close();
      await store?.close();
    })();
    return closing;
  };
  const fail = () => {
    process.exitCode = 1;
    void stop().catch(() => {
      process.exitCode = 1;
    });
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void stop().catch(fail);
    });
  try {
    store = await openStore({ databaseUrl: config.databaseUrl });
    runtime = await prepareAutonomousJobs({
      store,
      rootDirectory: config.rootDir,
      stateDirectory: config.stateDir,
      cells: config.jobCells,
      storage: storage.filter((entry) => entry !== platformStorage),
      platform:
        selection.engine === "inngest" && platformStorage
          ? { cell: selection.cell, storage: platformStorage }
          : { engine: "native" },
      controlDatabaseUrl: config.databaseUrl,
      ...(process.env.GODSEYE_JOBS_WORKER_MODULE
        ? { workerModule: resolve(process.env.GODSEYE_JOBS_WORKER_MODULE) }
        : {}),
    });
    await runtime.start({ signal: abort.signal, onFailure: fail });
    process.stdout.write(
      `Autonomous jobs supervisor ready: ${runtime.cells.length} application cells (${runtime.cells.filter(isNativeCell).length} native) and ${runtime.maintenance === "inngest" ? "one independent platform engine" : "supervisor-timed platform maintenance"}. Owner HTTP may stop. Local process separation is not container qualification.\n`,
    );
  } catch {
    await stop();
    throw new Error("Autonomous local runtime refused startup");
  }
}
void start().catch(() => {
  process.stderr.write(
    "Autonomous jobs failed. Verify local bindings, current owner cell settings, private permissions and external PostgreSQL/Redis health.\n",
  );
  process.exitCode = 1;
});
