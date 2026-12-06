import type {
  SubmitInventoryInput,
  WATCH_ERRORS,
  Watch,
  WatchKind,
  WatchRun,
} from "@godseye/contracts";
import { type DatabaseAccess, type Store, schema } from "@godseye/store";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { AgentAdmissionGate } from "./agent-controls.js";
import { DomainError } from "./errors.js";
import type { FoundationState } from "./foundation-data.js";
import type { DelegatedTask } from "./orchestration-delegation.js";
import type { Actor } from "./policy.js";
import type { SecurityKnowledge } from "./security-ports.js";

export type WatchRow = typeof schema.watchDefinitions.$inferSelect;
export type WatchRunRow = typeof schema.watchRuns.$inferSelect;
export type WatchError = (typeof WATCH_ERRORS)[number];
export type WatchDelta = NonNullable<WatchRun["delta"]>;

/** Agent profile facts the watch engine needs; read from `agent_profiles` by default. */
export interface WatchProfile {
  id: string;
  projectId: string;
  revision: number;
  paused: boolean;
  maxCostMicros: number;
}
/** Observed state of a delegated Hermes task; `chargedMicros` comes from the Foundation run. */
export interface WatchTaskOutcome {
  state: string;
  output: string | null;
  reason: string | null;
  chargedMicros: number | null;
}
export interface WatchAgents {
  launchDelegated(
    actor: Actor,
    input: { profileId: string; expectedRevision: number; input: string },
    key: string,
    delegated: DelegatedTask,
  ): Promise<unknown>;
  stopDelegated?(id: string): Promise<void>;
}
export interface WatchNotifier {
  notify(
    projectId: string | null,
    level: "info" | "success" | "warning" | "critical",
    title: string,
    body: string,
    idempotencyKey?: string,
  ): Promise<{ state: string }>;
}
export interface WatchOptions {
  now: () => Date;
  /** Getter so the knowledge plane may be constructed after the watch engine. */
  knowledge: () => SecurityKnowledge | undefined;
  agents: () => WatchAgents | undefined;
  notifications?: () => WatchNotifier | undefined;
  controls: AgentAdmissionGate;
  /** Inventory collectors run by `inventory-refresh`; none by default. */
  inventoryCollectors?: Array<() => Promise<SubmitInventoryInput[]>>;
  profiles?: (db: DatabaseAccess, id: string) => Promise<WatchProfile | null>;
  taskOutcome?: (db: DatabaseAccess, id: string) => Promise<WatchTaskOutcome | null>;
  /** Lease of a claimed deterministic run; an expired lease is recorded as failed INTERNAL. */
  leaseMs?: number;
  /** A Hermes run still unsettled after this long fails with TIMED_OUT. */
  maxAgentRunMs?: number;
}
export interface WatchState {
  store: Store;
  now: () => Date;
  request: FoundationState;
  knowledge: () => SecurityKnowledge | undefined;
  agents: () => WatchAgents | undefined;
  notifications: () => WatchNotifier | undefined;
  controls: AgentAdmissionGate;
  inventoryCollectors: Array<() => Promise<SubmitInventoryInput[]>>;
  profiles: (db: DatabaseAccess, id: string) => Promise<WatchProfile | null>;
  taskOutcome: (db: DatabaseAccess, id: string) => Promise<WatchTaskOutcome | null>;
  leaseMs: number;
  maxAgentRunMs: number;
}

export const WATCH_DEFAULTS = {
  leaseMs: 10 * 60_000,
  maxAgentRunMs: 2 * 60 * 60_000,
  pageSize: 50,
  schedulerMs: 30_000,
  windowMs: 30 * 24 * 60 * 60_000,
  promptBytes: 8_192,
} as const;
export const HERMES_KINDS: readonly WatchKind[] = [
  "cve-triage",
  "dependency-freshness",
  "platform-releases",
  "custom-research",
];
export const watchActor = (projectId: string): Actor => ({
  id: "watch-worker",
  kind: "service",
  projectIds: [projectId],
});
export const emptyDelta = (): WatchDelta => ({ added: 0, removed: 0, changed: 0, items: [] });
export const deltaIsEmpty = (delta: WatchDelta | null) =>
  !delta || delta.added + delta.removed + delta.changed === 0;

export async function profileFromStore(
  db: DatabaseAccess,
  id: string,
): Promise<WatchProfile | null> {
  const [row] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, id));
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.projectId,
    revision: row.revision,
    paused: row.paused,
    maxCostMicros: row.limits.maxCostMicros ?? 0,
  };
}
export async function taskOutcomeFromStore(
  db: DatabaseAccess,
  id: string,
): Promise<WatchTaskOutcome | null> {
  const [task] = await db.select().from(schema.agentTasks).where(eq(schema.agentTasks.id, id));
  if (!task) return null;
  const [run] = task.runId
    ? await db.select().from(schema.executionRuns).where(eq(schema.executionRuns.id, task.runId))
    : [];
  return {
    state: task.state,
    output: task.output,
    reason: task.reason,
    chargedMicros: run ? Number(run.chargedMicros) : null,
  };
}

export async function watchFor(db: DatabaseAccess, id: string) {
  const [row] = await db
    .select()
    .from(schema.watchDefinitions)
    .where(eq(schema.watchDefinitions.id, id));
  if (!row) throw new DomainError("NOT_FOUND", "Watch not found", 404);
  return row;
}
export async function runFor(db: DatabaseAccess, id: string) {
  const [row] = await db.select().from(schema.watchRuns).where(eq(schema.watchRuns.id, id));
  if (!row) throw new DomainError("NOT_FOUND", "Watch run not found", 404);
  return row;
}
/** Rolling 30-day spend of one watch, in cost micros. */
export async function spent30d(db: DatabaseAccess, watchId: string, now: Date) {
  const [row] = await db
    .select({
      total: sql<string | number | null>`coalesce(sum(${schema.watchRuns.costMicros}), 0)`,
    })
    .from(schema.watchRuns)
    .where(
      and(
        eq(schema.watchRuns.watchId, watchId),
        gte(schema.watchRuns.queuedAt, new Date(now.getTime() - WATCH_DEFAULTS.windowMs)),
      ),
    );
  return Number(row?.total ?? 0);
}
export async function lastRun(db: DatabaseAccess, watchId: string) {
  const [row] = await db
    .select()
    .from(schema.watchRuns)
    .where(eq(schema.watchRuns.watchId, watchId))
    .orderBy(desc(schema.watchRuns.queuedAt), desc(schema.watchRuns.id))
    .limit(1);
  return row ?? null;
}

export function runView(row: WatchRunRow): WatchRun {
  return {
    id: row.id,
    watchId: row.watchId,
    watchRevision: row.watchRevision,
    trigger: row.trigger,
    state: row.state,
    queuedAt: row.queuedAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    summary: row.summary,
    delta: row.delta,
    costMicros: row.costMicros,
    agentTaskId: row.agentTaskId,
    error: (row.error as WatchError | null) ?? null,
    notified: row.notified,
  };
}
export async function watchView(db: DatabaseAccess, row: WatchRow, now: Date): Promise<Watch> {
  const latest = await lastRun(db, row.id);
  return {
    id: row.id,
    key: row.key,
    kind: row.kind,
    executor: row.executor,
    builtin: row.builtin,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    schedule: row.schedule,
    projectId: row.projectId,
    profileId: row.profileId,
    config: row.config ?? null,
    budget: { perRunMicros: row.perRunMicros, monthlyMicros: row.monthlyMicros },
    notify: row.notify,
    spentMicros30d: await spent30d(db, row.id, now),
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    lastRun: latest ? runView(latest) : null,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Truncates to a UTF-8 byte budget without splitting a code point. */
export function clampBytes(text: string, bytes: number) {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= bytes) return text;
  let end = bytes;
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}
