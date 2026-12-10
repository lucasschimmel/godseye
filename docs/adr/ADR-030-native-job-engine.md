# ADR-030: Native per-cell job engine beside Inngest

Status: accepted, 2026-12-09. Extends ADR-011; Inngest remains available per cell.

## Context

ADR-011 made the Foundation journal the only effect authority for jobs: leases, fencing, epochs,
effect policies, the transactional outbox, HOLD and owner reconciliation already live there. The
per-cell Inngest engine added in the continuation amendment does only four things on top:

1. it owns the cron calendar of a cell (one `cron-<definition>` function per definition);
2. it carries application events from the cell's bridge to `ingestApplicationEvent`;
3. it retries that admission and observes the resulting runs;
4. it runs a signed SDK worker.

Each of these is either already implemented by Foundation (the fixture cron scheduler claims fires
with compare-and-set on `nextFireAt`; admission is idempotent by envelope id and hash) or by the
source bridge (`app_job_events` rows stay undelivered until a durable receipt exists, so the bridge
already redrives). Meanwhile each Inngest cell costs a native server plus Redis and PostgreSQL, four
listener ports plus a worker port, at least ten queue workers (fewer silently never dispatches),
long-lived engine keys, restart-to-reload cron catalogs and an SSPL server licence. No cell has run
on the dedicated server yet.

## Decision

1. **Engine port, chosen per cell.** A cell selects exactly one engine: `native` or `inngest`. Both
   implement the same seam: an application transport `{send, settled}` over the
   `CellAdmission` methods of `JobEngine` (`ingestApplicationEvent`, `applicationEventAccepted`,
   `applicationEventSettled`). Foundation stays the sole execution and effect authority for both.
2. **Native transport.** `createNativeCell` admits envelopes directly: if a receipt exists it
   returns; otherwise it calls `ingestApplicationEvent` and acknowledges the source only when
   `applicationEventAccepted` confirms the durable receipt. Any failure leaves the source row
   undelivered and the bridge redrives it; replays collapse on the receipt, and a changed payload
   under the same id stays an `IDEMPOTENCY_CONFLICT`. Envelopes from another cell or producer are
   refused before admission.
3. **Native calendar.** Native cells are absent from `inngestEnvironmentIds`, so the existing
   Foundation scheduler claims their cron fires (`cron:<fire>` dedupe key, one catch-up, HOLD and
   pause respected). Definition changes apply on the next tick; no restart or re-registration.
4. **Configuration.** `GODSEYE_JOB_CELLS` is a strict JSON array whose entries carry
   `engine: "native"` (`projectId`, `environmentId`, `applicationPort`) or `engine: "inngest"`
   (the existing six ports). The legacy `GODSEYE_INNGEST_CELLS` keeps working and means Inngest for
   every entry; setting both is refused. Ports and environments stay distinct across engines.
5. **Status.** `JobEngineStatus.state` gains `local_native` (control API `1.28.0`). `local_inngest`
   is reported whenever at least one Inngest cell exists, with a reason that names a mixed setup.
   Both remain composition metadata, not live health.
6. **Rust is deferred to the executor.** Throughput is not the bottleneck: jobs are seconds-scale
   and a PostgreSQL claim handles far more than the expected load. A Rust daemon is justified later
   as an isolated executor for tenant code (process supervision, cgroups, hard timeouts), speaking a
   lease/heartbeat/result protocol to the controller. It is out of scope here.

## Consequences

- A native cell needs no binary, keys, Redis or workflow database: only its application listener and
  the 1 s bridge pump. The Foundation consumer and job scheduler already run in the controller.
- Inngest multi-step workflows (`step.run`, sleeps, wait-for-event) are not reproduced. GODSEYE does
  not use them beyond admission and observation; settlement is read from Foundation.
- Event latency is bounded by the bridge pump interval (1 s) instead of Inngest's queue.
- Native cells provide no external engine attestation: evidence reports `native:<environment>` and
  says nothing about process isolation, which ADR-011 already leaves to a future remote worker.
- The autonomous supervisor (`apps/jobs-runtime`) and the demo (`apps/jobs-local`) select the engine
  per cell with the same configuration shape.
