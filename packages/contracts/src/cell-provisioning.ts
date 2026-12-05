import { z } from "zod";
import { ConfigureBackend } from "./backend-configuration.js";
import { AdmitDatabase } from "./database.js";
import { AdmitInfrastructure } from "./infrastructure.js";
import { RegisterJobDefinition } from "./jobs.js";

export const ProvisionCell = z
  .object({
    application: AdmitInfrastructure,
    database: AdmitDatabase.omit({ intent: true }),
    backend: ConfigureBackend,
    job: RegisterJobDefinition.omit({ projectId: true, environmentId: true }).extend({
      handler: z.literal("application.archive"),
      trigger: z
        .object({
          kind: z.literal("event"),
          eventType: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/),
        })
        .strict(),
    }),
  })
  .strict();
export type ProvisionCellInput = z.infer<typeof ProvisionCell>;
export const ComposedCellTransition = z
  .object({
    /** "abandon" ends a failed staging that never allocated anything. */
    action: z.enum(["stop", "resume", "release", "abandon"]),
  })
  .strict();
export type ComposedCellTransitionInput = z.infer<typeof ComposedCellTransition>;
export const CellProvisionState = z.enum([
  "preparing",
  "queued",
  "waiting",
  "interrupted",
  "ready",
  "stopping",
  "stopped",
  "resuming",
  "releasing",
  "released",
]);
export type CellProvisionStateInput = z.infer<typeof CellProvisionState>;

export const CellProvision = z
  .object({
    id: z.uuid(),
    projectId: z.uuid(),
    environmentId: z.uuid(),
    databaseAllocationId: z.uuid(),
    state: CellProvisionState,
    errorCode: z.string().max(100).nullable(),
  })
  .strict();
export type CellProvisionView = z.infer<typeof CellProvision>;
