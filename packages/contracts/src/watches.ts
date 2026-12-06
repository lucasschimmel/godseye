import { z } from "zod";

/**
 * Watch engine (ADR-023). A watch is an owner-authorized standing definition for recurring passive
 * work: a deterministic handler (feeds, inventory, matching) or a Hermes agent run under a fixed
 * profile, budget and read-only data. Agents may propose watches; only the owner creates or
 * enlarges one. Runs notify on change only ("deltas or silence").
 */
const Id = z.string().uuid();
const Moment = z.string().datetime();
const Revision = z.number().int().positive();

/** Built-in handlers. `custom-research` is the owner-defined (Éclaireur) kind. */
export const WATCH_KINDS = [
  "advisory-sync",
  "cert-fr-bulletins",
  "inventory-refresh",
  "vulnerability-match",
  "cve-triage",
  "dependency-freshness",
  "platform-releases",
  "custom-research",
] as const;
export type WatchKind = (typeof WATCH_KINDS)[number];
export const WATCH_EXECUTORS = ["deterministic", "hermes"] as const;
export const WATCH_TRIGGERS = ["schedule", "manual", "event"] as const;
export const WATCH_RUN_STATES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
] as const;
export type WatchRunState = (typeof WATCH_RUN_STATES)[number];
/** Fixed failure codes; remote text never reaches a run record. */
export const WATCH_ERRORS = [
  "PAUSED",
  "BUDGET_EXHAUSTED",
  "FEED_UNAVAILABLE",
  "FEED_INVALID",
  "AGENT_UNAVAILABLE",
  "AGENT_FAILED",
  "SOURCE_BLOCKED",
  "TIMED_OUT",
  "INTERNAL",
] as const;
export const WATCH_LIMITS = {
  watches: 64,
  customSources: 20,
  objectiveBytes: 4_096,
  summaryBytes: 8_192,
  deltaItems: 50,
  runsRetainedPerWatch: 200,
  /** Shortest gap allowed between two scheduled fires of a watch. */
  minScheduleIntervalMinutes: 15,
  /** Ceiling per run and per rolling 30 days, in cost micros ($1 = 1,000,000). */
  maxRunMicros: 2_000_000,
  maxMonthlyMicros: 50_000_000,
} as const;

const Cron = z
  .string()
  .trim()
  .regex(/^(\S+\s+){4}\S+$/, "Five-field UTC cron expression");
const SourceUrl = z
  .string()
  .trim()
  .url()
  .max(2048)
  .refine((value) => value.startsWith("https://"), "https sources only");

export const CustomWatchConfig = z
  .object({
    objective: z.string().trim().min(1).max(WATCH_LIMITS.objectiveBytes),
    sources: z.array(SourceUrl).max(WATCH_LIMITS.customSources),
    outputFormat: z.enum(["digest", "table", "bullets"]).default("digest"),
  })
  .strict();
export const WatchBudget = z
  .object({
    perRunMicros: z.number().int().min(0).max(WATCH_LIMITS.maxRunMicros),
    monthlyMicros: z.number().int().min(0).max(WATCH_LIMITS.maxMonthlyMicros),
  })
  .strict();
export const WatchNotify = z
  .object({
    onDelta: z.boolean(),
    /** Findings at or above this priority notify immediately (security watches). */
    minimumPriority: z.enum(["P1", "P2", "P3", "P4"]).nullable().default("P1"),
  })
  .strict();

export const WatchRunView = z.object({
  id: Id,
  watchId: Id,
  watchRevision: Revision,
  trigger: z.enum(WATCH_TRIGGERS),
  state: z.enum(WATCH_RUN_STATES),
  queuedAt: Moment,
  startedAt: Moment.nullable(),
  finishedAt: Moment.nullable(),
  summary: z.string().max(WATCH_LIMITS.summaryBytes).nullable(),
  delta: z
    .object({
      added: z.number().int().nonnegative(),
      removed: z.number().int().nonnegative(),
      changed: z.number().int().nonnegative(),
      items: z.array(z.string().max(400)).max(WATCH_LIMITS.deltaItems),
    })
    .nullable(),
  costMicros: z.number().int().nonnegative().nullable(),
  agentTaskId: Id.nullable(),
  error: z.enum(WATCH_ERRORS).nullable(),
  notified: z.boolean(),
});
export type WatchRun = z.infer<typeof WatchRunView>;

export const WatchView = z.object({
  id: Id,
  key: z.string().max(80),
  kind: z.enum(WATCH_KINDS),
  executor: z.enum(WATCH_EXECUTORS),
  builtin: z.boolean(),
  name: z.string().max(80),
  description: z.string().max(400),
  enabled: z.boolean(),
  schedule: z.string().nullable(),
  projectId: Id.nullable(),
  profileId: Id.nullable(),
  config: CustomWatchConfig.nullable(),
  budget: WatchBudget,
  notify: WatchNotify,
  spentMicros30d: z.number().int().nonnegative(),
  nextRunAt: Moment.nullable(),
  lastRun: WatchRunView.nullable(),
  revision: Revision,
  createdAt: Moment,
  updatedAt: Moment,
});
export type Watch = z.infer<typeof WatchView>;

export const AgentControlsView = z.object({
  /** Kill switch: when paused, no watch, agent, coding or plan work is admitted. */
  paused: z.boolean(),
  reason: z.string().max(400).nullable(),
  changedAt: Moment.nullable(),
  revision: z.number().int().nonnegative(),
});
export type AgentControls = z.infer<typeof AgentControlsView>;

export const WatchOverview = z.object({
  controls: AgentControlsView,
  watches: z.array(WatchView),
  running: z.array(WatchRunView),
});
export type WatchOverviewView = z.infer<typeof WatchOverview>;

export const CreateWatch = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(400).default(""),
    schedule: Cron,
    projectId: Id.nullable().default(null),
    profileId: Id,
    config: CustomWatchConfig,
    budget: WatchBudget,
    notify: WatchNotify,
  })
  .strict();
export type CreateWatchInput = z.input<typeof CreateWatch>;
export const UpdateWatch = z
  .object({
    expectedRevision: Revision,
    enabled: z.boolean().optional(),
    schedule: Cron.nullable().optional(),
    profileId: Id.nullable().optional(),
    config: CustomWatchConfig.optional(),
    budget: WatchBudget.optional(),
    notify: WatchNotify.optional(),
  })
  .strict();
export type UpdateWatchInput = z.input<typeof UpdateWatch>;
export const RunWatch = z.object({ expectedRevision: Revision }).strict();
export const WatchRunQuery = z.object({ cursor: z.string().max(200).optional() }).strict();
export const WatchRunPage = z.object({
  runs: z.array(WatchRunView),
  nextCursor: z.string().nullable(),
});
export const UpdateAgentControls = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    paused: z.boolean(),
    reason: z.string().trim().max(400).optional(),
  })
  .strict();
