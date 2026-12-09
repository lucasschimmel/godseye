import { z } from "zod";
import { LocalInngestCell } from "../../control-api/src/inngest-config.js";
import {
  type LocalJobCell,
  NativeJobCell,
  parseJobCells,
} from "../../control-api/src/job-cells-config.js";
import { workflowEndpoint } from "../../control-api/src/workflow-endpoint.js";

export const ExternalStorage = z
  .object({
    projectId: z.string().uuid(),
    environmentId: z.string().uuid(),
    postgresUri: z.string().max(4096),
    redisUri: z.string().max(4096),
  })
  .strict();
export type ExternalStorage = z.infer<typeof ExternalStorage>;
export function validateExternalStorage(raw: unknown, controlDatabaseUrl?: string) {
  const entries = z.array(ExternalStorage).min(1).max(21).parse(raw);
  const postgres = new Set<string>(),
    redis = new Set<string>(),
    scopes = new Set<string>();
  for (const entry of entries) {
    const pgEndpoint = workflowEndpoint(entry.postgresUri, "postgresql"),
      rdEndpoint = workflowEndpoint(entry.redisUri, "redis"),
      pg = pgEndpoint.url,
      rd = rdEndpoint.url;
    if (
      !pg.username ||
      !pg.password ||
      !/^\/[a-zA-Z0-9_-]+$/.test(pg.pathname) ||
      !rd.password ||
      !/^\/(?:0|[1-9]|1[0-5])?$/.test(rd.pathname)
    )
      throw new Error(
        "Private external workflow storage requires independent authenticated endpoints",
      );
    const scope = `${entry.projectId}:${entry.environmentId}`,
      pgId = `${pgEndpoint.hostKey}:${pg.port}${pg.pathname}`,
      rdId = `${rdEndpoint.hostKey}:${rd.port}`;
    if (scopes.has(scope) || postgres.has(pgId) || redis.has(rdId))
      throw new Error("Workflow cells cannot reuse scope, PostgreSQL databases or Redis instances");
    if (controlDatabaseUrl) {
      const control = new URL(controlDatabaseUrl);
      if (
        ["localhost", "127.0.0.1", "[::1]"].includes(control.hostname) &&
        (control.port || "5432") === pg.port &&
        control.pathname === pg.pathname
      )
        throw new Error("Workflow storage cannot reuse the owner control database");
    }
    scopes.add(scope);
    postgres.add(pgId);
    redis.add(rdId);
  }
  return entries;
}
export function localStorageUri(raw: string, protocol: "postgresql:" | "redis:") {
  return workflowEndpoint(raw, protocol === "postgresql:" ? "postgresql" : "redis").url;
}
/** Legacy autonomous input omitted `engine`: such an entry is an Inngest cell, as it always was. */
const AutonomousCellInput = z.union([
  NativeJobCell,
  LocalInngestCell.extend({ engine: z.literal("inngest").default("inngest") }).strict(),
]);
function parseJson(raw: string) {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Invalid autonomous job cell JSON");
  }
}
/** Strict per-cell engine selection with distinct ports and identities across every listed cell. */
export function normalizeAutonomousCells(input: unknown, reservedPorts: number[] = []) {
  const cells = z.array(AutonomousCellInput).max(20).parse(input);
  return parseJobCells(JSON.stringify(cells), reservedPorts);
}
export function autonomousCells(raw: string | undefined, reservedPorts: number[] = []) {
  return raw === undefined ? [] : normalizeAutonomousCells(parseJson(raw), reservedPorts);
}
/** An Inngest cell as its engine and SDK worker consume it: the engine selector is implied. */
export function inngestCellConfig(cell: LocalJobCell): LocalInngestCell {
  if (cell.engine !== "inngest")
    throw new Error("Inngest engine configuration requires an Inngest cell");
  const { engine: _engine, ...config } = cell;
  return config;
}

const NativePlatform = z.object({ engine: z.literal("native") }).strict();
const InngestPlatform = LocalInngestCell.extend({
  engine: z.literal("inngest").optional(),
}).strict();
export type PlatformSelection =
  | { engine: "native" }
  | { engine: "inngest"; cell: LocalInngestCell };
/**
 * `{"engine":"native"}` runs Foundation maintenance on a supervisor timer; any other accepted value
 * is the independent platform Inngest cell (legacy input carries no `engine`).
 */
export function parsePlatformSelection(raw: string): PlatformSelection {
  const input = z.union([NativePlatform, InngestPlatform]).parse(parseJson(raw));
  if (input.engine === "native") return { engine: "native" };
  const { engine: _engine, ...cell } = input;
  return { engine: "inngest", cell };
}

const CellSettings = z
  .object({
    allowedOrigins: z.array(z.string()),
    registrationEnabled: z.boolean(),
    maxFileMiB: z.number(),
    storageMiB: z.number(),
    maxFiles: z.number(),
    eventRetention: z.number(),
  })
  .strict();
export const InngestWorkerSettings = z
  .object({
    cell: LocalInngestCell,
    directory: z.string(),
    engineDirectory: z.string(),
    eventKey: z.string().regex(/^[a-f0-9]{64}$/),
    signingKey: z.string().regex(/^[a-f0-9]{64}$/),
    workerModule: z.string().optional(),
    settings: CellSettings,
  })
  .strict();
export type InngestWorkerSettings = z.infer<typeof InngestWorkerSettings>;
/** A native cell child holds no engine directory, keys or SDK listener: only its application. */
export const NativeWorkerSettings = z
  .object({
    cell: NativeJobCell,
    directory: z.string(),
    workerModule: z.string().optional(),
    settings: CellSettings,
  })
  .strict();
export type NativeWorkerSettings = z.infer<typeof NativeWorkerSettings>;
export const WorkerSettings = z.union([NativeWorkerSettings, InngestWorkerSettings]);
export type WorkerSettings = z.infer<typeof WorkerSettings>;
export const isNativeWorker = (settings: WorkerSettings): settings is NativeWorkerSettings =>
  "engine" in settings.cell && settings.cell.engine === "native";

/** No parent preloads, owner URLs, provider authority or arbitrary environment reaches a cell. */
export function workerEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = new Set([
    "systemroot",
    "windir",
    "temp",
    "tmp",
    "path",
    "pathext",
    "lang",
    "lc_all",
    "tz",
  ]);
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => allowed.has(name.toLowerCase())),
  );
}
