# ADR-023: Watch engine, standing passive grants and the agent kill switch

Status: accepted for implementation, 2026-12-06.

## Context

The owner wants several watch agents (CVE, competitive and technology watch) that run while the
workstation is off, can be enabled, disabled and run manually from the console, and stay within
budgets. The V1 policy already allows "approved recurring passive audits, log analysis, research,
draft generation" to run unchanged after one owner authorization. ADR-013 disabled Hermes' own
cron and gateway; ADR-014 forbids a second scheduler for agent tasks.

## Decision

A **watch** is an owner-authorized standing definition (migration `0032`): kind, executor
(deterministic handler or Hermes profile), schedule (five-field UTC cron), scope, per-run and
rolling 30-day budget, notification policy, revision. Built-in watches are seeded idempotently:
advisory sync, CERT-FR bulletins, inventory refresh and CVE matching (deterministic, enabled);
CVE triage, dependency freshness and platform releases (Hermes, disabled until a profile is
chosen). The owner creates custom research watches; agents may only propose them.

The control API runs one in-process watch scheduler beside the orchestration scheduler. It
coalesces missed fires into one run, claims runs with a lease, allows one active run per watch,
records expired leases as failed and never re-executes side effects. Hermes watches launch
ordinary delegated agent tasks through Foundation (`watch-worker` service actor): existing grants,
reservations, budgets and unknown-run reconciliation apply unchanged. Hermes' native cron stays
disabled; there is still one task scheduler (Foundation) and the watch scheduler only decides
*when* to ask it.

Runs notify only on change ("deltas or silence"). New findings at or above the watch's threshold
notify immediately through the existing redacted notification channels.

A single-row **kill switch** (`agent_controls`) pauses new admission of agent tasks, chat turns,
coding tasks, plan dispatch and watch runs. Stop, cancel and reconcile paths are never blocked.
Resuming requires owner step-up.

## Consequences

Recurring work no longer needs the owner present, within explicit budgets. Hermes watches stay
model-only until a broker-mediated fetch tool exists; custom research watches therefore work from
their objective and previous summary, and say so. The kill switch is a logical gate: physical
stop still follows each engine's existing proof rules.
