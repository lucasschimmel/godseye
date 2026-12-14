// The template consumes the in-repo SDK source; a standalone application imports "@godseye/sdk".
import {
  type JobHandlerFn,
  type JobWorker,
  type JobWorkerEnvironment,
  jobWorkerFromEnvironment,
} from "../../../packages/sdk/src/index.js";

const log = (line: string) => process.stdout.write(`[jobs] ${line}\n`);

/**
 * Event-triggered example: register a definition with `handler: "app.send-welcome"` and an event
 * trigger. The payload shape is the application's own; no personal data is logged.
 */
const sendWelcome: JobHandlerFn = async (task, { signal, effectKey }) => {
  const payload = task.event?.payload;
  const hasPayload = payload !== null && typeof payload === "object" && !Array.isArray(payload);
  signal.throwIfAborted();
  // Placeholder for an external effect (mail provider, webhook…). Pass `effectKey` as that
  // provider's idempotency key so a retried attempt of the same run never sends twice.
  log(
    `send-welcome event=${task.event?.id ?? "none"} payload=${hasPayload ? "object" : "absent"} idempotency-key=${effectKey}`,
  );
};

/** Cron example: register a definition with `handler: "app.nightly-cleanup"` and a cron trigger. */
const nightlyCleanup: JobHandlerFn = async (task, { signal, attempt }) => {
  signal.throwIfAborted();
  // Placeholder: delete expired application rows here, in bounded batches checking `signal`.
  log(`nightly-cleanup scheduled=${task.scheduledFor} attempt=${attempt}`);
};

export const templateJobHandlers: Record<string, JobHandlerFn> = {
  "send-welcome": sendWelcome,
  "nightly-cleanup": nightlyCleanup,
};

/** Starts the job worker when the deployment provides the jobs environment, else returns undefined. */
export function startTemplateJobWorker(env?: JobWorkerEnvironment): JobWorker | undefined {
  const worker = jobWorkerFromEnvironment(templateJobHandlers, env);
  worker?.start();
  return worker;
}
