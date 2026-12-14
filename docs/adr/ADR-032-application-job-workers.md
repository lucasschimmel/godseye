# ADR-032: Application job workers pull their work

- Status: Accepted
- Date: 2026-12-14
- Builds on: [ADR-011](ADR-011-durable-jobs-and-outbox.md), [ADR-030](ADR-030-native-job-engine.md)

## Context

The Foundation job engine schedules, leases, fences and retries runs, but the only handler a hosted
application can reach is `application.archive`, which records that an event arrived. An application
cannot run its own code on an event or a cron, which is the purpose of application jobs.

Two constraints rule out the obvious design (the platform calling the application):

- the job registry never runs tenant code on the controller (`jobs-state.ts`);
- delivered application containers run under `runsc` on an `--internal` network that only the edge
  joins; the control API has no network path to them, and adding one would widen the cell boundary.

## Decision

1. **Pull, not push.** The application's own process runs a worker loop (SDK `createJobWorker`) that
   long-polls its platform backend (`/api/app/v1/jobs/worker/*`, contract in
   `packages/contracts/src/application-job-worker.ts`). It reaches the backend the same way it
   already reaches auth, files and events, so no new network path into the cell exists.
2. **Application handlers are named `app.<name>`.** A definition whose `handler` starts with `app.`
   is executed by a platform-owned bridge handler that offers a task to the cell's workers and waits.
   The owner still registers definitions (console or API); a worker only announces the names it can
   run, and the console offers those names. A worker never creates or changes definitions.
3. **Foundation stays the authority.** The bridge handler runs inside the Foundation lease. A task:
   - never claimed before the deadline or abort → `failed` (`job:worker-unavailable`), retryable
     because nothing ran;
   - completed `succeeded` / `failed` → that outcome;
   - claimed, then silent past the heartbeat grace, the deadline or an abort → `unknown` for a
     `protected` definition, otherwise `failed` (`job:worker-lost`), following the existing retry
     rules. The task's `effectKey` is stable across attempts so the application can deduplicate.
4. **Worker credential.** Each cell derives a worker token
   `HMAC-SHA256(application auth material, "godseye-job-worker:v1:<project>:<environment>")`; the
   backend compares it in constant time. It is never logged or returned by the control API; the
   delivery runtime hands it to the application process as an environment variable.
5. **In-memory task broker.** Offered and claimed tasks live in the control API process. A restart
   loses them; the Foundation lease then expires and the run follows the `unknown`/retry rules, so no
   state is duplicated outside the journal.

## Consequences

- Hosted applications run their own job code without the platform executing tenant code or opening a
  path into the cell.
- A cell without a running worker accumulates `job:worker-unavailable` retries; this is surfaced in
  the console and by an incident on repeated failure.
- The detached `apps/jobs-runtime` supervisor keeps its owner-selected worker modules; extending the
  pull protocol to it is separate work.
- Long-running work is bounded by the definition's `timeoutSeconds` and the worker's heartbeats.
