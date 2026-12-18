import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const KEY = /^GODSEYE_[A-Z_]{1,40}$/;
const MAX_ENTRIES = 8;
const MAX_VALUE = 512;
/** Printable ASCII only: no newline can break out of the `KEY=VALUE` line of a Docker env file. */
const VALUE = /^[\x20-\x7e]*$/;

/**
 * Environment handed to a delivered container at creation. Strict so the privileged preview helper
 * accepts only a few platform-named variables and never arbitrary Docker options.
 */
export const WorkerEnvironment = z
  .record(z.string().regex(KEY), z.string().max(MAX_VALUE).regex(VALUE))
  .refine((entries) => Object.keys(entries).length <= MAX_ENTRIES, {
    message: "Too many worker environment entries",
  });
export type WorkerEnvironment = z.infer<typeof WorkerEnvironment>;

/** Validates without ever echoing a value (the token) into the thrown error. */
function checked(env: Record<string, string>): WorkerEnvironment {
  const parsed = WorkerEnvironment.safeParse(env);
  if (!parsed.success) throw new Error("Worker environment is invalid");
  return parsed.data;
}

/** Resolves the worker environment of one environment at staging time; undefined disables it. */
export type WorkerEnvironmentSource = (scope: {
  projectId: string;
  environmentId: string;
}) => WorkerEnvironment | undefined;

/**
 * Environment the application's `jobWorkerFromEnvironment` reads (ADR-032). Undefined when the
 * environment has no running job cell (no token) or no addressable backend origin.
 */
export function applicationWorkerEnvironment(input: {
  appUrl: string | undefined;
  projectId: string;
  environmentId: string;
  token: string | undefined;
}): WorkerEnvironment | undefined {
  if (!input.token || !input.appUrl) return undefined;
  const url = new URL(input.appUrl);
  if (url.origin !== input.appUrl || url.protocol !== "https:")
    throw new Error("Application worker URL must be a bare HTTPS origin");
  return checked({
    GODSEYE_APP_URL: url.origin,
    GODSEYE_PROJECT_ID: input.projectId,
    GODSEYE_ENVIRONMENT_ID: input.environmentId,
    GODSEYE_JOBS_TOKEN: input.token,
  });
}

/**
 * Runs `work` with a 0600 env file in a private 0700 directory, so values never reach a process
 * command line; the directory is removed once `work` settles. Without entries `work` gets null.
 */
export async function withEnvFile<T>(
  env: WorkerEnvironment | undefined,
  work: (path: string | null) => Promise<T>,
): Promise<T> {
  if (!env || Object.keys(env).length === 0) return work(null);
  const entries = checked(env);
  const directory = await mkdtemp(join(tmpdir(), "gdy-env-"));
  try {
    const path = join(directory, "worker.env");
    const content = Object.entries(entries)
      .map(([key, value]) => `${key}=${value}\n`)
      .join("");
    await writeFile(path, content, { mode: 0o600, flag: "wx" });
    return await work(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
