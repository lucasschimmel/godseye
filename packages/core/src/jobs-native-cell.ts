import { ApplicationJobEnvelope, type ApplicationJobEnvelopeInput } from "@godseye/contracts";
import { DomainError } from "./errors.js";
import type { JobEngine } from "./jobs.js";
import type { ApplicationEventAuthority } from "./jobs-application.js";

/** The admission seam shared by every cell engine: Foundation alone creates runs and effects. */
export type CellAdmission = Pick<
  JobEngine,
  "ingestApplicationEvent" | "applicationEventAccepted" | "applicationEventSettled"
>;
export interface CellJobTransport {
  /** Resolves only once a durable Foundation admission receipt exists for the envelope. */
  send(event: ApplicationJobEnvelopeInput, signal: AbortSignal): Promise<void>;
  settled(event: ApplicationJobEnvelopeInput, signal: AbortSignal): Promise<boolean>;
}
export interface NativeCellOptions {
  authority: ApplicationEventAuthority;
  jobs: CellAdmission;
}
function assertCellEnvelope(authority: ApplicationEventAuthority, raw: unknown) {
  const envelope = ApplicationJobEnvelope.parse(raw);
  if (
    envelope.projectId !== authority.projectId ||
    envelope.environmentId !== authority.environmentId ||
    envelope.producerId !== authority.producerId
  )
    throw new DomainError("FORBIDDEN", "Application producer does not belong to this cell", 403);
  return envelope;
}
/**
 * Native cell engine: no external workflow server. Application events are admitted directly into
 * the Foundation journal (deduplicated by envelope id and hash) and cron definitions are claimed by
 * the Foundation job scheduler with compare-and-set on `nextFireAt`. Retries are the source bridge
 * redriving undelivered rows; effect safety stays with the Foundation effect policies.
 */
export function createNativeCell(options: NativeCellOptions): { transport: CellJobTransport } {
  const authority = Object.freeze(structuredClone(options.authority));
  return {
    transport: {
      async settled(raw, signal) {
        if (signal.aborted) return false;
        return options.jobs.applicationEventSettled(authority, assertCellEnvelope(authority, raw));
      },
      async send(raw, signal) {
        const envelope = assertCellEnvelope(authority, raw);
        if (signal.aborted) throw new Error("Application event dispatch aborted");
        if (await options.jobs.applicationEventAccepted(authority, envelope)) return;
        await options.jobs.ingestApplicationEvent(authority, envelope);
        if (signal.aborted) throw new Error("Application event dispatch aborted");
        // Acknowledge the source only against the durable receipt, never the call's return alone.
        if (!(await options.jobs.applicationEventAccepted(authority, envelope)))
          throw new Error("Foundation did not record an admission receipt for the event");
      },
    },
  };
}
