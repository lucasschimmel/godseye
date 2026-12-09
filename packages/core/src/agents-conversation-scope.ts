import {
  AGENT_DEFAULTS,
  AGENT_PROVIDER_BILLING,
  AGENT_PROVIDERS,
  type AGENT_ROLES,
  type AgentBillingMode,
  type AgentConversationScopeInput,
  type AgentLimitsInput,
  type AgentProfileScope,
  type AgentProviderName,
  type OpenAgentConversationInput,
} from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { asc, eq } from "drizzle-orm";
import { DEFAULT_SKILL_SELECTION, isPinnedSkill, resolveSkill } from "./agents-grounding-skills.js";
import { findAgentProfile, insertAgentProfile } from "./agents-profiles.js";
import type { AgentProviderProfile } from "./agents-provider.js";
import {
  type AgentState,
  activeScope,
  assertNotBusy,
  currentProfile,
  type ProfileRow,
  profileHash,
} from "./agents-state.js";
import { DomainError } from "./errors.js";
import { appendAudit } from "./journal.js";
import type { Actor } from "./policy.js";

type Role = (typeof AGENT_ROLES)[number];
/** Role of a conversation when the owner does not choose one under "Avancé". */
export const CONVERSATION_ROLE: Role = "operations";
/** Limits of a server-created conversation profile: one bounded model call per turn, no tools. */
export const CONVERSATION_LIMITS: AgentLimitsInput = {
  maxOutputTokens: AGENT_DEFAULTS.maxOutputTokens,
  timeoutSeconds: AGENT_DEFAULTS.timeoutSeconds,
  maxCostMicros: AGENT_DEFAULTS.maxCostMicros,
  maxTurns: 1,
  maxRequests: 1,
};
/** The reviewed concierge skill a platform conversation profile loads. */
const PLATFORM_SKILL = { id: "godseye-concierge", version: "1.0.0" } as const;

/** One active environment a conversation may run in, with the revisions its profile pins. */
export interface ScopeTarget {
  projectId: string;
  environmentId: string;
  projectRevision: number;
  environmentRevision: number;
}
/** Production first, then development and preview, then by name: a stable anchor choice. */
const KIND_ORDER = ["production", "development", "preview"];

/**
 * Every environment the actor may run Hermes in today: project active (not suspended or being
 * deleted), environment ordinary and unexpired. The same `activeScope` rule admission uses.
 */
export async function activeTargets(
  state: AgentState,
  tx: DatabaseAccess,
  actor: Actor,
): Promise<ScopeTarget[]> {
  const projects = await tx.select().from(schema.projects).orderBy(asc(schema.projects.name));
  const environments = await tx.select().from(schema.environments);
  const targets: ScopeTarget[] = [];
  for (const project of projects) {
    const owned = environments
      .filter((e) => e.projectId === project.id && e.kind !== "recovery" && !e.recoveryHold)
      .sort(
        (a, b) =>
          KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name),
      );
    for (const environment of owned) {
      const scope = await activeOrNull(state, tx, actor, project.id, environment.id);
      if (scope)
        targets.push({
          projectId: project.id,
          environmentId: environment.id,
          projectRevision: scope.project.revision,
          environmentRevision: scope.environment.revision,
        });
    }
  }
  return targets;
}
/** `activeScope`, with an inactive scope (a typed refusal) reported as null; other errors throw. */
async function activeOrNull(
  state: AgentState,
  tx: DatabaseAccess,
  actor: Actor,
  projectId: string,
  environmentId: string,
) {
  try {
    return await activeScope(state, tx, actor, projectId, environmentId);
  } catch (error) {
    if (error instanceof DomainError) return null;
    throw error;
  }
}

/**
 * Whether the provider holds a credential for exactly this scope, role, provider and billing mode.
 * Asks the same pure `supports` admission uses; no key or token ever leaves the provider.
 */
export function credentialFor(
  state: AgentState,
  target: ScopeTarget,
  role: Role,
  scope: AgentProfileScope,
  provider: AgentProviderName,
  billing: AgentBillingMode,
): boolean {
  if (!state.provider?.qualified) return false;
  const probe: AgentProviderProfile = {
    id: target.environmentId,
    projectId: target.projectId,
    environmentId: target.environmentId,
    role,
    provider,
    ...(billing === "subscription" ? { billing } : {}),
    ...(scope === "platform" ? { scope } : {}),
    model: AGENT_DEFAULTS.model,
    limits: CONVERSATION_LIMITS,
    revision: 0,
    projectRevision: target.projectRevision,
    environmentRevision: target.environmentRevision,
    hash: "0".repeat(64),
    paused: false,
    skill: resolveSkill(role, DEFAULT_SKILL_SELECTION),
    tools: [],
  };
  return state.provider.supports(probe);
}
/** Every (provider, billing) pair the platform knows, in fixed order. */
export const CREDENTIAL_KINDS = AGENT_PROVIDERS.flatMap((provider) =>
  AGENT_PROVIDER_BILLING[provider].map((billing) => ({ provider, billing })),
);

/** Candidate environments for a requested scope, best first; platform means every environment. */
export function scopeCandidates(targets: ScopeTarget[], scope: AgentConversationScopeInput) {
  if (scope.kind === "platform") return targets;
  if (scope.kind === "project") return targets.filter((t) => t.projectId === scope.projectId);
  return targets.filter(
    (t) => t.projectId === scope.projectId && t.environmentId === scope.environmentId,
  );
}

/** Whether a budget caps platform spending recorded on this anchor (project or exact profile). */
export async function platformBudgeted(
  tx: DatabaseAccess,
  projectId: string,
  profileId?: string,
): Promise<boolean> {
  const rows = await tx.select().from(schema.usageBudgets);
  return rows.some(
    (row) =>
      row.projectId === projectId &&
      (row.metadata.scope === "project" ||
        (profileId !== undefined &&
          row.metadata.scope === "profile" &&
          row.metadata.scopeId === profileId)),
  );
}
/**
 * Admission rule of ADR-028: a platform profile is read-only and, on API billing, needs a budget
 * on its anchor project. Environment profiles are unaffected.
 */
export async function assertPlatformAdmission(tx: DatabaseAccess, profile: ProfileRow) {
  if (profile.scope !== "platform") return;
  if (profile.toolPolicy)
    throw new DomainError(
      "AGENT_PLATFORM_READ_ONLY",
      "A platform conversation profile cannot hold tools",
      422,
    );
  if (profile.billing === "api" && !(await platformBudgeted(tx, profile.projectId, profile.id)))
    throw new DomainError(
      "AGENT_PLATFORM_BUDGET_REQUIRED",
      "A platform conversation on API billing needs a budget on its anchor project",
      409,
    );
}

/**
 * Finds the profile a conversation runs under, refreshing or creating a server-owned one.
 * Refuses when no key is bound for the exact scope; never falls back to a wider or other key.
 */
export async function resolveConversationProfile(
  state: AgentState,
  tx: DatabaseAccess,
  actor: Actor,
  input: Pick<OpenAgentConversationInput, "scope" | "role" | "provider" | "billing" | "model">,
): Promise<ProfileRow> {
  const role = input.role ?? CONVERSATION_ROLE;
  const scope: AgentProfileScope = input.scope.kind === "platform" ? "platform" : "environment";
  const targets = scopeCandidates(await activeTargets(state, tx, actor), input.scope);
  if (!targets.length)
    throw new DomainError("AGENT_SCOPE_INACTIVE", "No active environment for this scope", 409);
  const target = targets.find((t) =>
    credentialFor(state, t, role, scope, input.provider, input.billing),
  );
  if (!target)
    throw new DomainError(
      "AGENT_BINDING_MISSING",
      scope === "platform"
        ? "No platform key is bound for this provider and billing mode"
        : "No key is bound for this scope, role, provider and billing mode",
      409,
    );
  const choice = { ...target, role, scope, provider: input.provider, billing: input.billing };
  const existing = await findAgentProfile(tx, { ...choice, model: input.model });
  if (existing) return refreshed(state, tx, actor, existing, target);
  return insertAgentProfile(state, tx, actor, {
    ...choice,
    origin: "conversation",
    model: input.model,
    limits: CONVERSATION_LIMITS,
    toolPolicy: null,
    skill: resolveSkill(role, scope === "platform" ? PLATFORM_SKILL : DEFAULT_SKILL_SELECTION),
  });
}

/**
 * A server-owned profile whose project or environment revision moved (a rename, a resize) is
 * re-pinned to the current revisions: same model, limits and no tools, so nothing is widened.
 * An owner profile is never changed here: the owner reconfigures it.
 */
async function refreshed(
  state: AgentState,
  tx: DatabaseAccess,
  actor: Actor,
  row: ProfileRow,
  target: ScopeTarget,
): Promise<ProfileRow> {
  const current =
    row.projectRevision === target.projectRevision &&
    row.environmentRevision === target.environmentRevision &&
    isPinnedSkill(row.skill, row.role);
  if (current || row.origin !== "conversation" || row.hash !== profileHash(row, row.toolPolicy)) {
    await currentProfile(state, tx, row);
    return row;
  }
  await assertNotBusy(tx, row.id);
  const skill = isPinnedSkill(row.skill, row.role)
    ? row.skill
    : resolveSkill(row.role, row.scope === "platform" ? PLATFORM_SKILL : DEFAULT_SKILL_SELECTION);
  const next: ProfileRow = {
    ...row,
    projectRevision: target.projectRevision,
    environmentRevision: target.environmentRevision,
    skill,
    revision: row.revision + 1,
    updatedAt: state.now(),
  };
  next.hash = profileHash(next, next.toolPolicy);
  await tx.update(schema.agentProfiles).set(next).where(eq(schema.agentProfiles.id, row.id));
  await appendAudit(
    tx,
    actor,
    row.projectId,
    "agent.profile.refreshed",
    `Re-pinned conversation profile ${row.id} to revision ${next.revision}`,
  );
  await currentProfile(state, tx, next);
  return next;
}
