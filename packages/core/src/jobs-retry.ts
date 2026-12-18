import { type JobRunView, RetryJobRun, type RetryJobRunInput } from "@godseye/contracts";
import { DomainError, parseInput } from "./errors.js";
import { assertFresh, recordRequest, requestFor } from "./foundation-data.js";
import { assertHandler, createRun } from "./jobs-runs.js";
import { activeCell, definitionFor, type JobState, jobRunFor, runView } from "./jobs-state.js";
import { appendAudit, write } from "./journal.js";
import { type Actor, assertOwner } from "./policy.js";

const RETRYABLE_STATES: readonly string[] = ["failed", "unknown"];
export const JOB_RETRY_ERRORS = {
  notRetryable: "JOB_RUN_NOT_RETRYABLE",
  reconciliationRequired: "RECONCILIATION_REQUIRED",
  alreadyRetried: "JOB_RUN_ALREADY_RETRIED",
} as const;

/**
 * Owner retry of a terminal run. The original run is never re-opened: a fresh manual run of the
 * same definition starts at attempt 1, deduplicated by `retry:<originalRunId>`. An uncertain
 * protected effect must be reconciled first, because a blind re-run could apply it twice.
 */
export async function retryJobRun(
  state: JobState,
  actor: Actor,
  id: string,
  input: RetryJobRunInput,
  key: string,
): Promise<JobRunView> {
  assertOwner(actor);
  assertFresh(actor, state.request);
  const data = parseInput(RetryJobRun, input);
  return write(state.store, async (tx) => {
    const receipt = await requestFor(tx, actor, key, "job.retry", { id, ...data });
    if (receipt.existing) return runView(await jobRunFor(tx, actor, receipt.existing.resourceId));
    const original = await jobRunFor(tx, actor, id);
    if (!RETRYABLE_STATES.includes(original.state))
      throw new DomainError(
        JOB_RETRY_ERRORS.notRetryable,
        "Only a failed or unknown run can be retried",
        409,
      );
    if (original.state !== data.expectedState)
      throw new DomainError("REVISION_CONFLICT", "Job run is not in the expected state", 409);
    const definition = await definitionFor(tx, actor, original.definitionId);
    if (original.state === "unknown" && definition.effectPolicy === "protected")
      throw new DomainError(
        JOB_RETRY_ERRORS.reconciliationRequired,
        "Reconcile the uncertain protected run before retrying it",
        409,
      );
    if (definition.paused)
      throw new DomainError("DEFINITION_PAUSED", "Paused jobs cannot be retried", 409);
    await assertHandler(state, tx, definition.handler, definition.environmentId);
    await activeCell(state, tx, actor, definition.projectId, definition.environmentId);
    const { row, created } = await createRun(state, tx, {
      definition,
      trigger: "manual",
      dedupeKey: `retry:${original.id}`,
      scheduledFor: state.now(),
    });
    if (!created)
      throw new DomainError(JOB_RETRY_ERRORS.alreadyRetried, "This run was already retried", 409);
    await recordRequest(tx, state.request, key, receipt.digest, row.id, "job.retry");
    await appendAudit(
      tx,
      actor,
      row.projectId,
      "job.retried",
      `Queued owner retry ${row.id} of ${original.state} run ${original.id} (${definition.name})`,
    );
    return runView(row);
  });
}
