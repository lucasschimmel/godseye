import { z } from "zod";

/**
 * Local mirror of the application job worker protocol (ADR-032,
 * `packages/contracts/src/application-job-worker.ts`). The SDK ships as a standalone browser/server
 * bundle that only depends on the application contracts, so the wire schemas are mirrored here;
 * `tests/sdk-job-worker.test.ts` keeps them equal to the platform contract.
 */
export const JOB_HANDLER_PREFIX = "app." as const;
export const JobHandlerName = z.string().regex(/^[a-z][a-z0-9.-]{0,59}$/);
export const JobWorkerId = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);
export const JOB_WORKER_PATHS = {
  claim: "/jobs/worker/claim",
  heartbeat: (taskId: string) => `/jobs/worker/tasks/${taskId}/heartbeat`,
  complete: (taskId: string) => `/jobs/worker/tasks/${taskId}/complete`,
} as const;
export const JOB_MAX_WAIT_SECONDS = 25;
export const JOB_HEARTBEAT_GRACE_SECONDS = 30;
export const JOB_MAX_HANDLERS = 100;
export const JOB_MESSAGE_LIMIT = 500;

export const JobTaskSchema = z
  .object({
    taskId: z.string().uuid(),
    /** Application handler name, without the `app.` prefix. */
    handler: JobHandlerName,
    trigger: z.enum(["cron", "event", "manual"]),
    attempt: z.number().int().min(1),
    /** Stable across attempts of one run: use it as the idempotency key of external effects. */
    effectKey: z.string().min(1).max(200),
    scheduledFor: z.string().datetime(),
    /** Absolute deadline; the platform stops waiting for a completion after it. */
    deadline: z.string().datetime(),
    event: z
      .object({
        id: z.string().uuid(),
        type: z.string(),
        userId: z.string(),
        payload: z.json(),
        occurredAt: z.string().datetime(),
      })
      .strict()
      .optional(),
  })
  .strict();
/** A task claimed from the platform backend. */
export type JobTask = z.infer<typeof JobTaskSchema>;
export const JobClaimResultSchema = z.object({ task: JobTaskSchema.nullable() }).strict();
export const JobHeartbeatResultSchema = z
  .object({ cancelled: z.boolean(), deadline: z.string().datetime() })
  .strict();
export const JobCompletionResultSchema = z.object({ accepted: z.literal(true) }).strict();
export interface JobCompletion {
  status: "succeeded" | "failed";
  message?: string;
}
