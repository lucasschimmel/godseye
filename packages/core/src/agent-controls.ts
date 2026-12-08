import { type AgentControls, UpdateAgentControls } from "@godseye/contracts";
import { type DatabaseAccess, type Store, schema } from "@godseye/store";
import { eq, inArray } from "drizzle-orm";
import { DomainError, parseInput } from "./errors.js";
import { assertFresh, foundationState, recordRequest, requestFor } from "./foundation-data.js";
import { appendAudit, write } from "./journal.js";
import { type Actor, assertOwner } from "./policy.js";

/** Admission gate consumed by the agent, coding, orchestration and watch engines. */
export interface AgentAdmissionGate {
  /** Throws `AGENTS_PAUSED` (409) while the kill switch is engaged. */
  assertRunning(db?: DatabaseAccess): Promise<void>;
}
/** Best-effort protective stops requested when the owner engages the kill switch. */
export interface AgentStopTargets {
  agents?: () => { cancel(actor: Actor, id: string, key: string): Promise<unknown> } | undefined;
  coding?: () => { cancel(actor: Actor, id: string, key: string): Promise<unknown> } | undefined;
  watches?: () => { cancelActive(actor: Actor): Promise<number> } | undefined;
}
export interface AgentControlOptions {
  now: () => Date;
  stops?: AgentStopTargets;
}
export interface AgentStopReport {
  agentTasks: number;
  codingTasks: number;
  watchRuns: number;
  /** Stops that raised; their engines keep their own reconciliation paths. */
  failed: number;
}

const ACTIVE = ["queued", "running"];

/** Reads the single kill-switch row; a missing row means "running" (migration seeds it). */
export async function readControls(db: DatabaseAccess): Promise<AgentControls> {
  const [row] = await db.select().from(schema.agentControls).where(eq(schema.agentControls.id, 1));
  return {
    paused: row?.paused ?? false,
    reason: row?.reason ?? null,
    changedAt: row?.changedAt?.toISOString() ?? null,
    revision: row?.revision ?? 0,
  };
}

/**
 * Single owner kill switch (ADR-023). While paused, no agent task, chat turn, coding task, plan
 * dispatch or watch run is admitted; stop, cancel and reconcile paths stay open. Resuming needs a
 * fresh owner passkey session.
 */
export class AgentControlEngine implements AgentAdmissionGate {
  constructor(
    private readonly store: Store,
    private readonly options: AgentControlOptions,
  ) {}
  private get fresh() {
    return foundationState(this.store, { now: this.options.now });
  }
  async get(actor: Actor): Promise<AgentControls> {
    assertOwner(actor);
    return readControls(this.store.db);
  }
  async paused(db: DatabaseAccess = this.store.db) {
    return (await readControls(db)).paused;
  }
  async assertRunning(db: DatabaseAccess = this.store.db) {
    if (await this.paused(db))
      throw new DomainError("AGENTS_PAUSED", "Agent admission is paused by the owner", 409);
  }
  async update(actor: Actor, raw: unknown, key: string): Promise<AgentControls> {
    assertOwner(actor);
    const input = parseInput(UpdateAgentControls, raw);
    const kind = "agent.controls.update";
    const outcome = await write(this.store, async (tx) => {
      const receipt = await requestFor(tx, actor, key, kind, input);
      const current = await readControls(tx);
      if (receipt.existing) return { view: current, pausedNow: false };
      if (current.revision !== input.expectedRevision)
        throw new DomainError("REVISION_CONFLICT", "Agent controls changed", 409);
      if (current.paused && !input.paused) assertFresh(actor, this.fresh);
      const now = this.options.now();
      const next = {
        paused: input.paused,
        reason: input.paused ? (input.reason ?? null) : null,
        changedAt: now,
        revision: current.revision + 1,
      };
      await tx
        .insert(schema.agentControls)
        .values({ id: 1, ...next })
        .onConflictDoUpdate({ target: schema.agentControls.id, set: next });
      await recordRequest(tx, this.fresh, key, receipt.digest, "agent-controls", kind);
      await appendAudit(
        tx,
        actor,
        null,
        input.paused ? "agent.controls.paused" : "agent.controls.resumed",
        `Agent kill switch revision ${next.revision}: ${input.paused ? "paused" : "running"}`,
      );
      return {
        view: { ...next, changedAt: now.toISOString() },
        pausedNow: input.paused && !current.paused,
      };
    });
    if (outcome.pausedNow) await this.stopActive(actor, outcome.view.revision);
    return outcome.view;
  }

  /** Requests a protective stop of active work through each engine's own cancel path. */
  async stopActive(actor: Actor, revision: number): Promise<AgentStopReport> {
    const report: AgentStopReport = { agentTasks: 0, codingTasks: 0, watchRuns: 0, failed: 0 };
    const stops = this.options.stops ?? {};
    const agents = stops.agents?.();
    if (agents) {
      const rows = await this.store.db
        .select({ id: schema.agentTasks.id })
        .from(schema.agentTasks)
        .where(inArray(schema.agentTasks.state, ACTIVE));
      for (const row of rows) {
        const ok = await this.attempt(() =>
          agents.cancel(actor, row.id, `kill-switch:agent:${revision}:${row.id}`),
        );
        report[ok ? "agentTasks" : "failed"] += 1;
      }
    }
    const coding = stops.coding?.();
    if (coding) {
      const rows = await this.store.db
        .select({ id: schema.codingTasks.id, metadata: schema.codingTasks.metadata })
        .from(schema.codingTasks);
      for (const row of rows.filter((r) => ACTIVE.includes(r.metadata.state))) {
        const ok = await this.attempt(() =>
          coding.cancel(actor, row.id, `kill-switch:coding:${revision}:${row.id}`),
        );
        report[ok ? "codingTasks" : "failed"] += 1;
      }
    }
    const watches = stops.watches?.();
    if (watches) report.watchRuns = await watches.cancelActive(actor);
    return report;
  }
  private async attempt(stop: () => Promise<unknown>) {
    try {
      await stop();
      return true;
    } catch (error) {
      // The engine keeps the task on its own reconcile path; the pause itself already holds.
      if (error instanceof DomainError) return false;
      throw error;
    }
  }
}
