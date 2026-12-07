import { SECURITY_LIMITS, type UpdateFinding } from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { DomainError } from "./errors.js";
import type { FindingRow } from "./security-data.js";

type Update = z.infer<typeof UpdateFinding>;
const DAY_MS = 24 * 60 * 60 * 1000;

function waiverUntil(data: Update, now: Date): Date | null {
  if (data.status !== "waived") return null;
  const until = new Date(data.waiverUntil ?? "");
  if (Number.isNaN(until.getTime()) || until.getTime() <= now.getTime())
    throw new DomainError("WAIVER_INVALID", "A waiver must end in the future", 422);
  if (until.getTime() - now.getTime() > SECURITY_LIMITS.waiverMaxDays * DAY_MS)
    throw new DomainError(
      "WAIVER_TOO_LONG",
      `A waiver lasts at most ${SECURITY_LIMITS.waiverMaxDays} days`,
      422,
    );
  return until;
}

/**
 * Owner triage of one finding. A `fixed` finding is closed by inventory evidence and cannot be
 * re-triaged; owner statuses are new, triaged, waived (bounded expiry) and false_positive.
 */
export async function applyTriage(
  db: DatabaseAccess,
  row: FindingRow,
  data: Update,
  now: Date,
): Promise<void> {
  if (row.revision !== data.expectedRevision)
    throw new DomainError("REVISION_CONFLICT", "Security finding changed", 409);
  if (row.status === "fixed")
    throw new DomainError(
      "INVALID_TRANSITION",
      "A fixed finding only reopens from a new inventory",
      409,
    );
  const until = waiverUntil(data, now);
  await db
    .update(schema.securityFindings)
    .set({
      status: data.status,
      waiverUntil: until,
      resolvedAt: data.status === "false_positive" ? now : null,
      note: data.note === undefined ? row.note : data.note || null,
      revision: row.revision + 1,
    })
    .where(eq(schema.securityFindings.id, row.id));
}
