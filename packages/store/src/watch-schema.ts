import type { WatchKind, WatchRunState } from "@godseye/contracts";
import { boolean, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

const moment = (name: string) => timestamp(name, { withTimezone: true });

/** Owner-authorized standing definitions for recurring passive work (ADR-023). */
export const watchDefinitions = pgTable("watch_definitions", {
  id: uuid("id").primaryKey(),
  key: text("key").notNull().unique(),
  kind: text("kind").$type<WatchKind>().notNull(),
  executor: text("executor").$type<"deterministic" | "hermes">().notNull(),
  builtin: boolean("builtin").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  enabled: boolean("enabled").notNull(),
  schedule: text("schedule"),
  projectId: uuid("project_id"),
  profileId: uuid("profile_id"),
  config: jsonb("config").$type<{
    objective: string;
    sources: string[];
    outputFormat: "digest" | "table" | "bullets";
  } | null>(),
  perRunMicros: integer("per_run_micros").notNull(),
  monthlyMicros: integer("monthly_micros").notNull(),
  notify: jsonb("notify")
    .$type<{ onDelta: boolean; minimumPriority: "P1" | "P2" | "P3" | "P4" | null }>()
    .notNull(),
  /** Opaque per-watch memory (previous snapshot digest, cursors) used to compute deltas. */
  state: jsonb("state").$type<Record<string, unknown>>().notNull(),
  nextRunAt: moment("next_run_at"),
  revision: integer("revision").notNull(),
  createdAt: moment("created_at").notNull(),
  updatedAt: moment("updated_at").notNull(),
});

export const watchRuns = pgTable("watch_runs", {
  id: uuid("id").primaryKey(),
  watchId: uuid("watch_id").notNull(),
  watchRevision: integer("watch_revision").notNull(),
  trigger: text("trigger").$type<"schedule" | "manual" | "event">().notNull(),
  state: text("state").$type<WatchRunState>().notNull(),
  idempotencyKey: text("idempotency_key"),
  queuedAt: moment("queued_at").notNull(),
  startedAt: moment("started_at"),
  finishedAt: moment("finished_at"),
  leaseUntil: moment("lease_until"),
  summary: text("summary"),
  delta: jsonb("delta").$type<{
    added: number;
    removed: number;
    changed: number;
    items: string[];
  } | null>(),
  costMicros: integer("cost_micros"),
  agentTaskId: uuid("agent_task_id"),
  error: text("error"),
  notified: boolean("notified").notNull(),
});

/** Single-row kill switch for every agent, coding, plan and watch admission. */
export const agentControls = pgTable("agent_controls", {
  id: integer("id").primaryKey(),
  paused: boolean("paused").notNull(),
  reason: text("reason"),
  changedAt: moment("changed_at"),
  revision: integer("revision").notNull(),
});
