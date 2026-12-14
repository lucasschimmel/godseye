import { z } from "zod";

/**
 * Application job worker protocol (ADR-032). The hosted application's own process pulls work from
 * its platform backend; the platform never calls into the application container. Every route lives
 * under `${APP_BASE}/jobs/worker` and needs the cell scope headers plus
 * `Authorization: Bearer <worker token>`.
 */
export const APPLICATION_JOB_HANDLER_PREFIX = "app." as const;
/** Name an application handler declares; the definition's `handler` is `app.<name>`. */
export const ApplicationJobHandlerName = z.string().regex(/^[a-z][a-z0-9.-]{0,59}$/);
export const applicationJobHandler = (name: string) => `${APPLICATION_JOB_HANDLER_PREFIX}${name}`;

export const APPLICATION_JOB_WORKER_PATHS = {
  claim: "/jobs/worker/claim",
  heartbeat: (taskId: string) => `/jobs/worker/tasks/${taskId}/heartbeat`,
  complete: (taskId: string) => `/jobs/worker/tasks/${taskId}/complete`,
} as const;
/** Error codes the worker routes return for an unknown task or a second completion. */
export const APPLICATION_JOB_TASK_ERRORS = {
  notFound: "JOB_TASK_NOT_FOUND",
  conflict: "JOB_TASK_CONFLICT",
} as const;
/** Longest long-poll a claim may request. */
export const APPLICATION_JOB_MAX_WAIT_SECONDS = 25;
/** A claimed task without heartbeat or completion for this long is treated as lost. */
export const APPLICATION_JOB_HEARTBEAT_GRACE_SECONDS = 30;

export const ApplicationJobClaim = z
  .object({
    workerId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
    handlers: z.array(ApplicationJobHandlerName).min(1).max(100),
    waitSeconds: z.number().int().min(0).max(APPLICATION_JOB_MAX_WAIT_SECONDS).default(0),
  })
  .strict();
export type ApplicationJobClaimInput = z.input<typeof ApplicationJobClaim>;

export const ApplicationJobTask = z
  .object({
    taskId: z.string().uuid(),
    /** Application handler name, without the `app.` prefix. */
    handler: ApplicationJobHandlerName,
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
export type ApplicationJobTask = z.infer<typeof ApplicationJobTask>;
export const ApplicationJobClaimResult = z.object({ task: ApplicationJobTask.nullable() }).strict();

export const ApplicationJobHeartbeatResult = z
  .object({ cancelled: z.boolean(), deadline: z.string().datetime() })
  .strict();

export const ApplicationJobCompletion = z
  .object({
    status: z.enum(["succeeded", "failed"]),
    /** Short diagnostic retained with the run; never put secrets or personal data here. */
    message: z.string().max(500).optional(),
  })
  .strict();
export type ApplicationJobCompletionInput = z.infer<typeof ApplicationJobCompletion>;
export const ApplicationJobCompletionResult = z.object({ accepted: z.literal(true) }).strict();
