import { createHmac, timingSafeEqual } from "node:crypto";
import {
  APPLICATION_JOB_TASK_ERRORS,
  APPLICATION_JOB_WORKER_PATHS,
  ApplicationJobClaim,
  type ApplicationJobClaimInput,
  ApplicationJobClaimResult,
  ApplicationJobCompletion,
  type ApplicationJobCompletionInput,
  ApplicationJobCompletionResult,
  ApplicationJobHeartbeatResult,
  type ApplicationJobTask,
} from "@godseye/contracts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { APP_BASE, ApplicationError, type ApplicationScopeInput } from "./contracts.js";
import { boundedBody } from "./runtime.js";
import type { ApplicationState } from "./state.js";

/**
 * The platform side of the worker protocol (ADR-032), implemented by the control API's per-cell task
 * broker. `heartbeat` and `complete` throw an error whose `code` is one of
 * `APPLICATION_JOB_TASK_ERRORS` for an unknown task or a second completion.
 */
export interface ApplicationJobWorkerPort {
  claim(input: ApplicationJobClaimInput, signal: AbortSignal): Promise<ApplicationJobTask | null>;
  heartbeat(taskId: string): { cancelled: boolean; deadline: string };
  complete(taskId: string, completion: ApplicationJobCompletionInput): { accepted: true };
}

const WORKER_BODY_BYTES = 8192;
const TaskId = z.string().uuid();

/** Derives the cell's worker credential; never log it or return it from an owner API. */
export function applicationJobWorkerToken(authMaterial: string, scope: ApplicationScopeInput) {
  return createHmac("sha256", authMaterial)
    .update(`godseye-job-worker:v1:${scope.projectId}:${scope.environmentId}`)
    .digest("base64url");
}

function assertWorker(state: ApplicationState, context: Context) {
  if (context.req.header("origin") !== undefined)
    throw new ApplicationError(
      "JOB_WORKER_ORIGIN_REFUSED",
      "Job workers run server-side; browser origins are refused",
      403,
    );
  const expected = Buffer.from(applicationJobWorkerToken(state.authMaterial, state.scope));
  const match = /^Bearer ([A-Za-z0-9_-]{1,128})$/.exec(context.req.header("authorization") ?? "");
  const presented = Buffer.from(match?.[1] ?? "");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected))
    throw new ApplicationError("JOB_WORKER_UNAUTHORIZED", "Job worker credential is invalid", 401);
}

async function workerInput<T extends z.ZodType>(context: Context, schema: T): Promise<z.output<T>> {
  if (context.req.header("content-type")?.split(";")[0] !== "application/json")
    throw new ApplicationError("INVALID_CONTENT_TYPE", "JSON content type is required", 415);
  const body = await boundedBody(context.req.raw, WORKER_BODY_BYTES);
  // An empty JSON request (e.g. a heartbeat) reads as `{}`; schemas with required fields refuse it.
  let value: unknown = {};
  try {
    if (body.byteLength) value = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new ApplicationError("INVALID_JSON", "Malformed JSON body", 400);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApplicationError("INVALID_INPUT", "Invalid job worker input", 422);
  return parsed.data;
}

function taskIdOf(context: Context) {
  const parsed = TaskId.safeParse(context.req.param("taskId"));
  if (!parsed.success)
    throw new ApplicationError(APPLICATION_JOB_TASK_ERRORS.notFound, "Job task not found", 404);
  return parsed.data;
}

/** Maps the broker's typed task errors onto the application error format. */
function taskCall<T>(call: () => T): T {
  try {
    return call();
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === APPLICATION_JOB_TASK_ERRORS.notFound)
      throw new ApplicationError(code, "Job task not found", 404);
    if (code === APPLICATION_JOB_TASK_ERRORS.conflict)
      throw new ApplicationError(code, "Job task is already settled", 409);
    throw error;
  }
}

/** Registers the worker routes only when the cell carries a job worker port. */
export function registerJobWorkerRoutes(app: Hono, state: ApplicationState) {
  const port = state.jobWorker;
  if (!port) return;
  app.post(`${APP_BASE}${APPLICATION_JOB_WORKER_PATHS.claim}`, async (context) => {
    assertWorker(state, context);
    const input = await workerInput(context, ApplicationJobClaim);
    // The request signal aborts when the worker disconnects, ending the long-poll.
    const task = await port.claim(input, context.req.raw.signal);
    return context.json(ApplicationJobClaimResult.parse({ task }));
  });
  app.post(`${APP_BASE}${APPLICATION_JOB_WORKER_PATHS.heartbeat(":taskId")}`, async (context) => {
    assertWorker(state, context);
    const taskId = taskIdOf(context);
    await workerInput(context, z.object({}).strict());
    const result = taskCall(() => port.heartbeat(taskId));
    return context.json(ApplicationJobHeartbeatResult.parse(result));
  });
  app.post(`${APP_BASE}${APPLICATION_JOB_WORKER_PATHS.complete(":taskId")}`, async (context) => {
    assertWorker(state, context);
    const taskId = taskIdOf(context);
    const completion = await workerInput(context, ApplicationJobCompletion);
    const result = taskCall(() => port.complete(taskId, completion));
    return context.json(ApplicationJobCompletionResult.parse(result));
  });
}
