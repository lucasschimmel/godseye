import { z } from "zod";
import {
  AGENT_BILLING_MODES,
  AGENT_PROFILE_SCOPES,
  AGENT_PROVIDERS,
  AGENT_ROLES,
  AgentTask,
  ModelLabel,
} from "./agents.js";
import { AgentTaskToolSelection } from "./agents-tools.js";

export const AGENT_CHAT_LIMITS = {
  conversations: 64,
  turns: 100,
  events: 256,
  historyMessages: 4,
  historyBytes: 16384,
  partialBytes: 32768,
  artifactBytes: 16384,
  outputs: 8,
  proposalMs: 3600000,
} as const;
const Id = z.string().uuid();
const Revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Moment = z.string().datetime();
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
/** Deterministic platform context appended to a chat turn as quoted untrusted data. */
export const AGENT_CHAT_GROUNDING = ["none", "security", "platform"] as const;
export type AgentChatGrounding = (typeof AGENT_CHAT_GROUNDING)[number];
export const AGENT_GROUNDING_SOURCES = ["security", "bulletins", "watches"] as const;
const Count = z.number().int().nonnegative().max(1000);
/** What a grounded turn's frozen input included (derived from that frozen input). */
export const AgentChatGroundingSummary = z
  .object({
    mode: z.enum(["security", "platform"]),
    cves: Count,
    findings: Count,
    bulletins: Count,
    projects: Count,
    incidents: Count,
    watches: Count,
    deploys: Count,
    unavailable: z.array(z.enum(AGENT_GROUNDING_SOURCES)).max(3),
    truncated: z.boolean(),
  })
  .strict();
export type AgentChatGroundingSummaryView = z.infer<typeof AgentChatGroundingSummary>;
const Title = z.string().trim().min(1).max(120);
/**
 * What a new conversation is about (ADR-028). `project` lets the server pick the project's
 * environment that holds a usable key; `platform` uses only a key bound as `platform`.
 */
export const AgentConversationScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("environment"), projectId: Id, environmentId: Id }).strict(),
  z.object({ kind: z.literal("project"), projectId: Id }).strict(),
  z.object({ kind: z.literal("platform") }).strict(),
]);
export type AgentConversationScopeInput = z.infer<typeof AgentConversationScope>;
/** The model a conversation runs on; validated exactly like a profile's provider/billing/model. */
export const AgentConversationModel = z
  .object({
    provider: z.enum(AGENT_PROVIDERS),
    billing: z.enum(AGENT_BILLING_MODES),
    model: ModelLabel,
  })
  .strict();
/** Legacy body: open a conversation on an existing profile. */
export const CreateProfileConversation = z
  .object({ profileId: Id, expectedRevision: Revision, title: Title })
  .strict();
/** Conversation-first body: the server resolves (or creates) the execution profile. */
export const OpenAgentConversation = AgentConversationModel.extend({
  scope: AgentConversationScope,
  role: z.enum(AGENT_ROLES).optional(),
  title: Title,
}).strict();
export type OpenAgentConversationInput = z.infer<typeof OpenAgentConversation>;
export const CreateAgentConversation = z.union([CreateProfileConversation, OpenAgentConversation]);
/** Switch model between turns; the scope and role never change. */
export const ChangeAgentConversationModel = AgentConversationModel.extend({
  expectedRevision: Revision,
}).strict();
/** One key the server can use: provider and billing mode, and the environment it is bound to. */
export const AgentConversationCredential = z
  .object({
    provider: z.enum(AGENT_PROVIDERS),
    billing: z.enum(AGENT_BILLING_MODES),
    projectId: Id,
    environmentId: Id,
    /**
     * Platform scope with API billing is admitted only when a budget caps its anchor project
     * (ADR-028); false here means such a conversation would be refused. Always true elsewhere.
     */
    budgeted: z.boolean(),
  })
  .strict();
export const AgentConversationScopeOption = z
  .object({
    scope: AgentConversationScope,
    /** Usable keys for this scope and the requested role; empty means none is bound. */
    credentials: z.array(AgentConversationCredential).max(64),
  })
  .strict();
/** One model of the reviewed catalog or the subscription allowlist, with its affordability. */
export const AgentConversationModelOption = AgentConversationModel.extend({
  inputMicrosPerMillion: z.number().int().positive().optional(),
  outputMicrosPerMillion: z.number().int().positive().optional(),
  expiresAt: Moment.optional(),
  /** False when the default limits cannot afford one attempt (`AGENT_MODEL_UNAFFORDABLE`). */
  affordable: z.boolean(),
}).strict();
/**
 * Everything the "new conversation" panel needs to explain availability. Advisory only: creation
 * and every turn re-check price, key, scope, budget and the kill switch on the server.
 */
export const AgentConversationOptions = z
  .object({
    role: z.enum(AGENT_ROLES),
    runtime: z.enum(["unconfigured", "available"]),
    paused: z.boolean(),
    /** Every provider, in fixed order, so the console can explain the ones it cannot offer. */
    providers: z.array(z.enum(AGENT_PROVIDERS)).max(8),
    models: z.array(AgentConversationModelOption).max(500),
    scopes: z.array(AgentConversationScopeOption).max(512),
    profiles: z.object({ used: z.number().int().nonnegative(), max: z.number().int() }).strict(),
  })
  .strict();
export type AgentConversationOptionsView = z.infer<typeof AgentConversationOptions>;
export const SendAgentChatTurn = z
  .object({
    input: z.string().trim().min(1).max(8192),
    expectedRevision: Revision,
    toolGrant: AgentTaskToolSelection.optional(),
    grounding: z.enum(AGENT_CHAT_GROUNDING).optional(),
  })
  .strict();
export const ResolveAgentProposal = z
  .object({ decision: z.enum(["approve", "reject"]), expectedHash: Hash })
  .strict();
export const AgentConversation = z
  .object({
    id: Id,
    profileId: Id,
    projectId: Id,
    environmentId: Id,
    profileRevision: Revision,
    profileHash: Hash,
    /** The execution profile's choices, for the conversation list and header. */
    scope: z.enum(AGENT_PROFILE_SCOPES).optional(),
    provider: z.enum(AGENT_PROVIDERS).optional(),
    billing: z.enum(AGENT_BILLING_MODES).optional(),
    model: ModelLabel.optional(),
    role: z.enum(AGENT_ROLES).optional(),
    title: z.string().max(120),
    revision: Revision,
    cursor: Revision,
    createdAt: Moment,
    updatedAt: Moment,
  })
  .strict();
export const AgentChatTurn = z
  .object({
    id: Id,
    conversationId: Id,
    sequence: Revision,
    task: AgentTask,
    partialText: z.string().max(32768),
    omittedTurns: Revision,
    grounding: AgentChatGroundingSummary.optional(),
  })
  .strict();
export const AgentChatArtifact = z
  .object({
    id: Id,
    conversationId: Id,
    turnId: Id,
    taskId: Id,
    name: z.string().max(120),
    mediaType: z.enum(["text/plain", "text/markdown", "application/json", "text/x-patch"]),
    content: z.string().max(16384),
    sha256: Hash,
    bytes: Revision,
    createdAt: Moment,
  })
  .strict();
export const AgentChatProposal = z
  .object({
    id: Id,
    conversationId: Id,
    turnId: Id,
    taskId: Id,
    planId: Id,
    expectedHash: Hash,
    projectId: Id,
    environmentId: Id,
    targetId: Id,
    expectedRevision: Revision,
    command: z.string().max(4096),
    reason: z.string().max(512),
    status: z.enum(["pending", "approved", "rejected", "expired", "stale"]),
    createdAt: Moment,
    expiresAt: Moment,
    resolvedAt: Moment.nullable(),
  })
  .strict();
export const AgentChatEvent = z
  .object({
    conversationId: Id,
    cursor: Revision,
    turnId: Id.nullable(),
    type: z.enum([
      "turn.created",
      "task.state",
      "text.delta",
      "output.created",
      "proposal.resolved",
    ]),
    text: z.string().max(4096).nullable(),
    state: z.string().max(40).nullable(),
    occurredAt: Moment,
  })
  .strict();
export const AgentConversationList = z
  .object({ conversations: z.array(AgentConversation).max(64) })
  .strict();
export const AgentConversationDetail = z
  .object({
    conversation: AgentConversation,
    turns: z.array(AgentChatTurn).max(100),
    artifacts: z.array(AgentChatArtifact).max(800),
    proposals: z.array(AgentChatProposal).max(800),
  })
  .strict();
export const AgentChatEvents = z
  .object({ reset: z.boolean(), cursor: Revision, events: z.array(AgentChatEvent).max(256) })
  .strict();
export type AgentConversationView = z.infer<typeof AgentConversation>;
export type AgentConversationDetailView = z.infer<typeof AgentConversationDetail>;
export type AgentChatArtifactView = z.infer<typeof AgentChatArtifact>;
export type AgentChatProposalView = z.infer<typeof AgentChatProposal>;
export type AgentChatEventView = z.infer<typeof AgentChatEvent>;
export type AgentChatEventsView = z.infer<typeof AgentChatEvents>;
export type CreateAgentConversationInput = z.infer<typeof CreateAgentConversation>;
export type SendAgentChatTurnInput = z.infer<typeof SendAgentChatTurn>;
export type ResolveAgentProposalInput = z.infer<typeof ResolveAgentProposal>;
