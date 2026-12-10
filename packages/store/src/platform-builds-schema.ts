import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/** Finished platform builds kept for trends beyond the Jenkins retention (migration 0037). */
export const platformBuildRecords = pgTable(
  "platform_build_records",
  {
    job: text("job").notNull(),
    number: integer("number").notNull(),
    result: text("result").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    durationMs: bigint("duration_ms", { mode: "number" }).notNull(),
    branch: text("branch"),
    commitSha: text("commit_sha"),
    failedStage: text("failed_stage"),
    /** `className › name` of each failed test case, capped by the recorder. */
    failedTests: jsonb("failed_tests").$type<string[]>().notNull().default([]),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.job, t.number] }),
    index("platform_build_records_started_idx").on(t.startedAt),
  ],
);

/** Idempotent owner requests to start a platform job. */
export const platformBuildTriggers = pgTable("platform_build_triggers", {
  key: text("key").primaryKey(),
  fingerprint: text("fingerprint").notNull(),
  job: text("job").notNull(),
  branch: text("branch"),
  state: text("state").$type<"pending" | "accepted" | "failed">().notNull(),
  actorId: text("actor_id").notNull(),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
  settledAt: timestamp("settled_at", { withTimezone: true }),
});
