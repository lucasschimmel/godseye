import type {
  AgentBillingMode,
  AgentLimitsInput,
  AgentModelPriceView,
  AgentProfileOrigin,
  AgentProfileScope,
  AgentProfileView,
  AgentProviderName,
  AgentTaskToolSelection,
  AgentToolPolicy,
} from "@godseye/contracts";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

export const agentProfiles = pgTable(
  "agent_profiles",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    environmentId: uuid("environment_id").notNull(),
    role: text("role").notNull(),
    provider: text("provider").$type<AgentProviderName>().notNull().default("openai"),
    /** API key (metered) or owner subscription plan; existing profiles read as "api". */
    billing: text("billing").$type<AgentBillingMode>().notNull().default("api"),
    /** One environment, or the platform through an explicitly platform-bound key (ADR-028). */
    scope: text("scope").$type<AgentProfileScope>().notNull().default("environment"),
    /** Created by the owner, or resolved by the server for a conversation (ADR-028). */
    origin: text("origin").$type<AgentProfileOrigin>().notNull().default("owner"),
    model: text("model").notNull(),
    limits: jsonb("limits").$type<AgentLimitsInput>().notNull(),
    toolPolicy: jsonb("tool_policy").$type<AgentToolPolicy>(),
    revision: integer("revision").notNull(),
    projectRevision: integer("project_revision").notNull(),
    environmentRevision: integer("environment_revision").notNull(),
    hash: text("hash").notNull(),
    paused: boolean("paused").notNull().default(false),
    skill: jsonb("skill").$type<AgentProfileView["skill"]>().notNull(),
    skillRef: uuid("skill_ref").notNull(),
    grantRef: uuid("grant_ref").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    unique("agent_profile_scope_model").on(
      t.projectId,
      t.environmentId,
      t.role,
      t.scope,
      t.provider,
      t.billing,
      t.model,
    ),
  ],
);
export const agentTasks = pgTable(
  "agent_tasks",
  {
    id: uuid("id").primaryKey(),
    profileId: uuid("profile_id").notNull(),
    projectId: uuid("project_id").notNull(),
    environmentId: uuid("environment_id").notNull(),
    profileRevision: integer("profile_revision").notNull(),
    profileSnapshot: jsonb("profile_snapshot").$type<AgentProfileView>().notNull(),
    toolGrant: jsonb("tool_grant").$type<AgentTaskToolSelection>(),
    /** Reviewed price frozen at admission (ADR-026); null only for tasks admitted before it. */
    price: jsonb("price").$type<AgentModelPriceView>(),
    /** Billing mode frozen at admission; a subscription task froze no price (null). */
    billing: text("billing").$type<AgentBillingMode>().notNull().default("api"),
    runId: uuid("run_id"),
    state: text("state").notNull(),
    providerRunId: text("provider_run_id"),
    input: text("input").notNull(),
    output: text("output"),
    reason: text("reason"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cancelRequested: boolean("cancel_requested").notNull().default(false),
    submissionIntended: boolean("submission_intended").notNull().default(false),
    deadline: timestamp("deadline", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("agent_task_profile_state").on(t.profileId, t.state),
    unique("agent_task_run").on(t.runId),
  ],
);
export const agentEvents = pgTable(
  "agent_events",
  {
    id: uuid("id").primaryKey(),
    taskId: uuid("task_id").notNull(),
    sequence: integer("sequence").notNull(),
    state: text("state").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  },
  (t) => [unique("agent_event_sequence").on(t.taskId, t.sequence)],
);
