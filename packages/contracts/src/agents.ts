import { z } from "zod";
import { AgentTaskToolSelection, AgentToolName, AgentToolPolicy } from "./agents-tools.js";

export const AGENT_ROLES = ["operations", "security", "research-marketing"] as const;
/** Historical single-model allowlist; the selectable catalog is now the reviewed usage prices (ADR-026). */
export const AGENT_MODELS = ["gpt-6-luna"] as const;
/** Model providers Hermes may reach through the trusted egress broker (ADR-026). */
export const AGENT_PROVIDERS = ["openai", "anthropic", "gemini", "mistral", "openrouter"] as const;
export type AgentProviderName = (typeof AGENT_PROVIDERS)[number];
/** The one fixed HTTPS destination per provider; grants and plans record it instead of a constant. */
export const AGENT_PROVIDER_HOSTS = {
  openai: "api.openai.com",
  anthropic: "api.anthropic.com",
  gemini: "generativelanguage.googleapis.com",
  mistral: "api.mistral.ai",
  openrouter: "openrouter.ai",
} as const satisfies Record<AgentProviderName, string>;
/** How a profile pays for model calls: an API key (metered) or the owner's subscription plan. */
export const AGENT_BILLING_MODES = ["api", "subscription"] as const;
export type AgentBillingMode = (typeof AGENT_BILLING_MODES)[number];
/**
 * Billing modes each provider allows. Only OpenAI offers a sanctioned plan-usage programme
 * ("Sign in with ChatGPT"); Anthropic forbids intermediating Claude subscription credentials.
 */
export const AGENT_PROVIDER_BILLING = {
  openai: ["api", "subscription"],
  anthropic: ["api"],
  gemini: ["api"],
  mistral: ["api"],
  openrouter: ["api"],
} as const satisfies Record<AgentProviderName, readonly AgentBillingMode[]>;
/**
 * Reviewed allowlist of models usable through a subscription. Plan usage is not priced per token,
 * so this list replaces the reviewed price catalog for subscription billing.
 */
export const AGENT_SUBSCRIPTION_MODELS = {
  openai: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-astra"],
  anthropic: [],
  gemini: [],
  mistral: [],
  openrouter: [],
} as const satisfies Record<AgentProviderName, readonly string[]>;
/**
 * What a profile serves (ADR-028): one environment, or the whole platform through a key bound
 * explicitly as `platform` (read-only concierge: no tools, its plans recorded in the key's
 * anchor environment). Absent on a profile means "environment".
 */
export const AGENT_PROFILE_SCOPES = ["environment", "platform"] as const;
export type AgentProfileScope = (typeof AGENT_PROFILE_SCOPES)[number];
/** Who created a profile: the owner, or the server when a conversation picked its model. */
export const AGENT_PROFILE_ORIGINS = ["owner", "conversation"] as const;
export type AgentProfileOrigin = (typeof AGENT_PROFILE_ORIGINS)[number];
export const agentBillingAllowed = (provider: AgentProviderName, billing: AgentBillingMode) =>
  (AGENT_PROVIDER_BILLING[provider] as readonly AgentBillingMode[]).includes(billing);
export const agentSubscriptionModelAllowed = (provider: AgentProviderName, model: string) =>
  (AGENT_SUBSCRIPTION_MODELS[provider] as readonly string[]).includes(model);
/** Bounded identifier shared with usage labels (model names, revisions, provider ids). */
export const BoundedLabel = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:/-]+$/);
/** Model name: a bounded label starting with an alphanumeric character (the broker uses the same rule). */
export const ModelLabel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/);
/** Upper rate bound shared with the broker: USD 10,000 per million tokens. */
export const AGENT_MAX_RATE_MICROS_PER_MILLION = 10_000_000_000;
const Rate = z.number().int().positive().max(AGENT_MAX_RATE_MICROS_PER_MILLION);
/** Reviewed price frozen at admission; the broker derives its allowance and reservation from it. */
export const AgentModelPrice = z
  .object({
    priceId: z.string().uuid(),
    inputMicrosPerMillion: Rate,
    outputMicrosPerMillion: Rate,
    /**
     * Long-context threshold of the reviewed price (ADR-027): the broker refuses prompts that could
     * exceed it, so the standard rates above always bound the real charge.
     */
    longContextAboveTokens: z.number().int().min(1).max(10_000_000).optional(),
  })
  .strict();
export type AgentModelPriceView = z.infer<typeof AgentModelPrice>;
/** One selectable (provider, model) pair: a reviewed, unexpired usage price exists for it. */
export const AgentModelOption = AgentModelPrice.extend({
  provider: z.enum(AGENT_PROVIDERS),
  model: ModelLabel,
  expiresAt: z.string().datetime(),
}).strict();
export type AgentModelOptionView = z.infer<typeof AgentModelOption>;
/** One selectable subscription (provider, model) pair from {@link AGENT_SUBSCRIPTION_MODELS}. */
export const AgentSubscriptionModelOption = z
  .object({ provider: z.enum(AGENT_PROVIDERS), model: ModelLabel })
  .strict();
export type AgentSubscriptionModelOptionView = z.infer<typeof AgentSubscriptionModelOption>;
/** Reviewed first-party skills; the exact version digest is pinned by infra/hermes/catalog.json. */
export const AGENT_SKILL_IDS = [
  "godseye-context",
  "godseye-security",
  "godseye-concierge",
  "godseye-research",
] as const;
export type AgentSkillId = (typeof AGENT_SKILL_IDS)[number];
const SkillVersion = z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);
/** Owner choice of one catalog skill at profile creation/configuration (default: context). */
export const AgentSkillSelection = z
  .object({ id: z.enum(AGENT_SKILL_IDS), version: SkillVersion })
  .strict();
export type AgentSkillSelectionInput = z.infer<typeof AgentSkillSelection>;
export const AGENT_STATES = [
  "queued",
  "running",
  "cancel_requested",
  "succeeded",
  "failed",
  "cancelled",
  "unknown",
  "reconciling",
] as const;
export const AGENT_DEFAULTS = {
  provider: "openai",
  model: "gpt-6-luna",
  maxOutputTokens: 1024,
  timeoutSeconds: 120,
  maxCostMicros: 10000,
  pollMs: 500,
  maxProfiles: 64,
  maxTasks: 500,
  maxEvents: 100,
  maxInputBytes: 8192,
} as const;
const Id = z.string().uuid();
const Revision = z.number().int().nonnegative();
const Moment = z.string().datetime();
export const AgentLimits = z
  .object({
    maxOutputTokens: z.number().int().min(32).max(2048),
    timeoutSeconds: z.number().int().min(5).max(300),
    maxCostMicros: z.number().int().min(1000).max(100000),
    maxTurns: z.number().int().min(1).max(4),
    maxRequests: z.number().int().min(1).max(4),
  })
  .strict();
export type AgentLimitsInput = z.infer<typeof AgentLimits>;
export const AgentProfileConfiguration = z
  .object({
    /** Omitted: "openai" at creation, the current provider on reconfiguration. */
    provider: z.enum(AGENT_PROVIDERS).optional(),
    /** Omitted: "api" at creation, the current billing mode on reconfiguration. */
    billing: z.enum(AGENT_BILLING_MODES).optional(),
    model: ModelLabel,
    limits: AgentLimits,
    toolPolicy: AgentToolPolicy.nullable().optional(),
    skill: AgentSkillSelection.optional(),
  })
  .strict();
function profilePolicy(
  input: { limits: AgentLimitsInput; toolPolicy?: AgentToolPolicy | null },
  context: z.RefinementCtx,
) {
  if (!input.toolPolicy && (input.limits.maxRequests !== 1 || input.limits.maxTurns !== 1))
    context.addIssue({
      code: "custom",
      message: "Model continuation requires an explicit tool policy",
    });
  if (
    input.toolPolicy &&
    (input.limits.maxRequests < 2 ||
      input.limits.maxRequests !== input.limits.maxTurns ||
      input.toolPolicy.timeoutSeconds > input.limits.timeoutSeconds)
  )
    context.addIssue({
      code: "custom",
      message: "Tool policy and model ceilings are inconsistent",
    });
}
export const CreateAgentProfile = AgentProfileConfiguration.extend({
  projectId: Id,
  environmentId: Id,
  role: z.enum(AGENT_ROLES),
  expectedProjectRevision: Revision,
  expectedEnvironmentRevision: Revision,
})
  .strict()
  .superRefine(profilePolicy);
export type CreateAgentProfileInput = z.infer<typeof CreateAgentProfile>;
export const ConfigureAgentProfile = AgentProfileConfiguration.extend({
  expectedRevision: Revision,
  expectedProjectRevision: Revision,
  expectedEnvironmentRevision: Revision,
}).strict();
export type ConfigureAgentProfileInput = z.infer<typeof ConfigureAgentProfile>;
export const ChangeAgentProfile = z.object({ expectedRevision: Revision }).strict();
export const AgentProfile = z
  .object({
    id: Id,
    projectId: Id,
    environmentId: Id,
    role: z.enum(AGENT_ROLES),
    provider: z.enum(AGENT_PROVIDERS).default("openai"),
    /** Absent means "api": profiles and task snapshots written before billing modes stay valid. */
    billing: z.enum(AGENT_BILLING_MODES).optional(),
    /** Absent means "environment" (every profile written before ADR-028). */
    scope: z.enum(AGENT_PROFILE_SCOPES).optional(),
    /** Absent means "owner" (every profile written before ADR-028). */
    origin: z.enum(AGENT_PROFILE_ORIGINS).optional(),
    model: ModelLabel,
    limits: AgentLimits,
    toolPolicy: AgentToolPolicy.optional(),
    revision: Revision,
    projectRevision: Revision,
    environmentRevision: Revision,
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    paused: z.boolean(),
    busy: z.boolean(),
    activeTaskId: Id.nullable(),
    skill: z
      .object({
        id: z.enum(AGENT_SKILL_IDS),
        version: SkillVersion,
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
    runtime: z.enum(["unconfigured", "available"]),
    tools: z.array(AgentToolName).max(5),
    createdAt: Moment,
    updatedAt: Moment,
  })
  .strict();
export type AgentProfileView = z.infer<typeof AgentProfile>;
export const LaunchAgentTask = z
  .object({
    profileId: Id,
    expectedRevision: Revision,
    input: z.string().trim().min(1).max(8192),
    toolGrant: AgentTaskToolSelection.optional(),
  })
  .strict();
export type LaunchAgentTaskInput = z.infer<typeof LaunchAgentTask>;
export const AgentTask = z
  .object({
    id: Id,
    profileId: Id,
    projectId: Id,
    environmentId: Id,
    profileRevision: Revision,
    toolGrant: AgentTaskToolSelection.optional(),
    /** Absent means "api"; a subscription task froze no price and reserved no money. */
    billing: z.enum(AGENT_BILLING_MODES).optional(),
    runId: Id.nullable(),
    state: z.enum(AGENT_STATES),
    providerRunId: z.string().max(128).nullable(),
    input: z.string().max(8192),
    output: z.string().max(32768).nullable(),
    reason: z.string().max(160).nullable(),
    usage: z
      .object({
        inputTokens: z.number().int().nonnegative().nullable(),
        outputTokens: z.number().int().nonnegative().nullable(),
        costState: z.literal("reserved-conservatively"),
      })
      .strict(),
    createdAt: Moment,
    updatedAt: Moment,
    finishedAt: Moment.nullable(),
  })
  .strict();
export type AgentTaskView = z.infer<typeof AgentTask>;
export const AgentEvent = z
  .object({
    id: Id,
    taskId: Id,
    sequence: z.number().int().positive(),
    state: z.enum(AGENT_STATES),
    occurredAt: Moment,
  })
  .strict();
export const AgentTaskDetail = z
  .object({ task: AgentTask, events: z.array(AgentEvent).max(100) })
  .strict();
export type AgentTaskDetailView = z.infer<typeof AgentTaskDetail>;
export const AgentTaskAction = z.object({ expectedRevision: Revision.optional() }).strict();
export const AgentOverview = z
  .object({
    status: z.enum(["unconfigured", "available"]),
    message: z.string().max(512),
    profiles: z.array(AgentProfile).max(64),
    tasks: z.array(AgentTask).max(100),
    roles: z.array(z.enum(AGENT_ROLES)),
    models: z.array(ModelLabel).max(500),
    catalog: z.array(AgentModelOption).max(500),
    subscriptionModels: z.array(AgentSubscriptionModelOption).max(64),
    defaults: AgentLimits,
    tools: z.array(AgentToolName).max(5),
  })
  .strict();
export type AgentOverviewView = z.infer<typeof AgentOverview>;
