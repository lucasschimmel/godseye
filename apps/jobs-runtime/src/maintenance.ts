import { setTimeout as wait } from "node:timers/promises";

export const NATIVE_MAINTENANCE_INTERVAL_MS = 60_000;

/**
 * Native platform maintenance: the supervisor itself reconciles expired Foundation leases on a
 * fixed interval, replacing the platform Inngest cron. The first pass runs immediately. Failures
 * reject the returned promise so the supervisor fails closed; abort ends the loop cleanly.
 */
export async function runNativeMaintenance(options: {
  reconcile(): Promise<unknown>;
  signal: AbortSignal;
  intervalMs?: number;
}) {
  const intervalMs = options.intervalMs ?? NATIVE_MAINTENANCE_INTERVAL_MS;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1)
    throw new Error("Invalid native maintenance interval");
  while (!options.signal.aborted) {
    await options.reconcile();
    try {
      await wait(intervalMs, undefined, { signal: options.signal });
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) throw error;
    }
  }
}
