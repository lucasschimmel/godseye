import { randomUUID } from "node:crypto";
import {
  AGENT_DEFAULTS,
  type AgentBillingMode,
  type AgentLimitsInput,
  type AgentProfileOrigin,
  type AgentProfileScope,
  type AgentProviderName,
  type AgentSkillSelectionInput,
  type AgentToolPolicy,
  ChangeAgentProfile,
  ConfigureAgentProfile,
  CreateAgentProfile,
} from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, eq } from "drizzle-orm";
import { admissionPrice } from "./agents-billing.js";
import { DEFAULT_SKILL_SELECTION, isPinnedSkill, resolveSkill } from "./agents-grounding-skills.js";
import {
  type AgentState,
  activeScope,
  assertNotBusy,
  type ProfileRow,
  profileFor,
  profileHash,
  profileView,
} from "./agents-state.js";
import { validateProfileToolPolicy } from "./agents-tools-policy.js";
import { DomainError, parseInput } from "./errors.js";
import { recordRequest, requestFor } from "./foundation-data.js";
import { appendAudit, write } from "./journal.js";
import { type Actor, assertOwner } from "./policy.js";

/** An explicit selection is re-pinned; otherwise a still-reviewed skill is kept, else the default. */
function configuredSkill(row: ProfileRow, selection?: AgentSkillSelectionInput) {
  if (selection) return resolveSkill(row.role, selection);
  return isPinnedSkill(row.skill, row.role)
    ? { ...row.skill }
    : resolveSkill(row.role, DEFAULT_SKILL_SELECTION);
}
async function scopeRevisions(
  state: AgentState,
  tx: DatabaseAccess,
  actor: Actor,
  input: {
    projectId: string;
    environmentId: string;
    expectedProjectRevision: number;
    expectedEnvironmentRevision: number;
  },
) {
  const scope = await activeScope(state, tx, actor, input.projectId, input.environmentId);
  if (
    scope.project.revision !== input.expectedProjectRevision ||
    scope.environment.revision !== input.expectedEnvironmentRevision
  )
    throw new DomainError("REVISION_CONFLICT", "Project or environment changed", 409);
  return scope;
}
export type ProfileChoice = Pick<
  NewAgentProfile,
  "projectId" | "environmentId" | "role" | "scope" | "provider" | "billing" | "model"
>;
/** The one profile with exactly this scope, role and model choice, if any. */
export async function findAgentProfile(
  tx: DatabaseAccess,
  choice: ProfileChoice,
): Promise<ProfileRow | undefined> {
  const [row] = await tx
    .select()
    .from(schema.agentProfiles)
    .where(
      and(
        eq(schema.agentProfiles.projectId, choice.projectId),
        eq(schema.agentProfiles.environmentId, choice.environmentId),
        eq(schema.agentProfiles.role, choice.role),
        eq(schema.agentProfiles.scope, choice.scope),
        eq(schema.agentProfiles.provider, choice.provider),
        eq(schema.agentProfiles.billing, choice.billing),
        eq(schema.agentProfiles.model, choice.model),
      ),
    );
  return row;
}
export async function createAgentProfile(
  state: AgentState,
  actor: Actor,
  raw: unknown,
  key: string,
) {
  assertOwner(actor);
  const input = parseInput(CreateAgentProfile, raw);
  if (input.toolPolicy) state.foundation.assertFreshOwner(actor);
  validateProfileToolPolicy(input.limits, input.toolPolicy ?? null);
  return write(state.store, async (tx) => {
    const receipt = await requestFor(tx, actor, key, "agent.profile.create", input);
    if (receipt.existing)
      return profileView(state, await profileFor(tx, receipt.existing.resourceId));
    await scopeRevisions(state, tx, actor, input);
    const provider = input.provider ?? AGENT_DEFAULTS.provider;
    const billing = input.billing ?? "api";
    const duplicate = await findAgentProfile(tx, {
      projectId: input.projectId,
      environmentId: input.environmentId,
      role: input.role,
      scope: "environment",
      provider,
      billing,
      model: input.model,
    });
    if (duplicate)
      throw new DomainError(
        "AGENT_PROFILE_EXISTS",
        "This environment already has this role and model",
        409,
      );
    const profile = await insertAgentProfile(state, tx, actor, {
      projectId: input.projectId,
      environmentId: input.environmentId,
      role: input.role,
      scope: "environment",
      origin: "owner",
      provider,
      billing,
      model: input.model,
      limits: input.limits,
      toolPolicy: input.toolPolicy ?? null,
      projectRevision: input.expectedProjectRevision,
      environmentRevision: input.expectedEnvironmentRevision,
      skill: resolveSkill(input.role, input.skill ?? DEFAULT_SKILL_SELECTION),
    });
    await recordRequest(tx, state.request, key, receipt.digest, profile.id, "agent.profile.create");
    return profileView(state, profile);
  });
}
export interface NewAgentProfile {
  projectId: string;
  environmentId: string;
  role: ProfileRow["role"];
  scope: AgentProfileScope;
  origin: AgentProfileOrigin;
  provider: AgentProviderName;
  billing: AgentBillingMode;
  model: string;
  limits: AgentLimitsInput;
  toolPolicy: AgentToolPolicy | null;
  projectRevision: number;
  environmentRevision: number;
  skill: ProfileRow["skill"];
}
/**
 * Inserts one profile with its resources and audit after the caller checked scope and duplicates.
 * Re-checks the price (or subscription allowlist) and the profile capacity; a platform profile
 * never carries a tool policy.
 */
export async function insertAgentProfile(
  state: AgentState,
  tx: DatabaseAccess,
  actor: Actor,
  input: NewAgentProfile,
): Promise<ProfileRow> {
  if (input.scope === "platform" && input.toolPolicy)
    throw new DomainError(
      "AGENT_PLATFORM_READ_ONLY",
      "A platform conversation profile cannot hold tools",
      422,
    );
  const rows = await tx
    .select({ id: schema.agentProfiles.id })
    .from(schema.agentProfiles)
    .limit(AGENT_DEFAULTS.maxProfiles);
  if (rows.length >= AGENT_DEFAULTS.maxProfiles)
    throw new DomainError("AGENT_PROFILE_LIMIT", "Agent profile capacity exceeded", 409);
  await admissionPrice(tx, input, state.now());
  const profile: ProfileRow = {
    ...input,
    id: randomUUID(),
    revision: 0,
    skillRef: randomUUID(),
    grantRef: randomUUID(),
    hash: "",
    paused: false,
    createdAt: state.now(),
    updatedAt: state.now(),
  };
  profile.hash = profileHash(profile, profile.toolPolicy);
  await tx.insert(schema.agentProfiles).values(profile);
  const resource = (id: string, kind: string, name: string) => ({
    id,
    projectId: profile.projectId,
    environmentId: profile.environmentId,
    kind,
    name,
    createdAt: state.now(),
  });
  await tx
    .insert(schema.resources)
    .values([
      resource(profile.id, "profile", "Hermes profile"),
      resource(profile.skillRef, "skill-version", "Pinned Hermes context skill"),
      resource(
        profile.grantRef,
        "grant",
        profile.toolPolicy ? "Bounded Hermes task policy" : "Bounded no-tools model policy",
      ),
    ]);
  await appendAudit(
    tx,
    actor,
    profile.projectId,
    "agent.profile.created",
    profile.scope === "platform"
      ? `Bound platform Hermes profile ${profile.id} to anchor environment ${profile.environmentId}`
      : `Bound Hermes profile ${profile.id} to environment ${profile.environmentId}`,
  );
  return profile;
}
export async function configureAgentProfile(
  state: AgentState,
  actor: Actor,
  id: string,
  raw: unknown,
  key: string,
) {
  assertOwner(actor);
  const input = parseInput(ConfigureAgentProfile, raw);
  return write(state.store, async (tx) => {
    const receipt = await requestFor(tx, actor, key, "agent.profile.configure", { id, ...input });
    const row = await profileFor(tx, id);
    if (receipt.existing) return profileView(state, row);
    const toolPolicy = input.toolPolicy === undefined ? row.toolPolicy : input.toolPolicy;
    validateProfileToolPolicy(input.limits, toolPolicy);
    if (
      toolPolicy &&
      (JSON.stringify(toolPolicy) !== JSON.stringify(row.toolPolicy) ||
        input.limits.maxRequests > row.limits.maxRequests ||
        input.limits.maxTurns > row.limits.maxTurns)
    )
      state.foundation.assertFreshOwner(actor);
    if (row.revision !== input.expectedRevision)
      throw new DomainError("REVISION_CONFLICT", "Agent profile changed", 409);
    await assertNotBusy(tx, id);
    await scopeRevisions(state, tx, actor, {
      projectId: row.projectId,
      environmentId: row.environmentId,
      ...input,
    });
    const provider = input.provider ?? row.provider;
    const billing = input.billing ?? row.billing;
    if (row.scope === "platform" && toolPolicy)
      throw new DomainError(
        "AGENT_PLATFORM_READ_ONLY",
        "A platform conversation profile cannot hold tools",
        422,
      );
    const twin = await findAgentProfile(tx, { ...row, provider, billing, model: input.model });
    if (twin && twin.id !== row.id)
      throw new DomainError(
        "AGENT_PROFILE_EXISTS",
        "This environment already has this role and model",
        409,
      );
    await admissionPrice(
      tx,
      { provider, billing, model: input.model, limits: input.limits },
      state.now(),
    );
    const next = {
      ...row,
      provider,
      billing,
      model: input.model,
      limits: input.limits,
      toolPolicy,
      projectRevision: input.expectedProjectRevision,
      environmentRevision: input.expectedEnvironmentRevision,
      revision: row.revision + 1,
      skill: configuredSkill(row, input.skill),
      updatedAt: state.now(),
    };
    next.hash = profileHash(next, next.toolPolicy);
    await tx.update(schema.agentProfiles).set(next).where(eq(schema.agentProfiles.id, id));
    await recordRequest(tx, state.request, key, receipt.digest, id, "agent.profile.configure");
    await appendAudit(
      tx,
      actor,
      row.projectId,
      "agent.profile.configured",
      `Updated profile ${id} revision ${next.revision}`,
    );
    return profileView(state, next);
  });
}
export async function pauseAgentProfile(
  state: AgentState,
  actor: Actor,
  id: string,
  raw: unknown,
  key: string,
  paused: boolean,
) {
  assertOwner(actor);
  const input = parseInput(ChangeAgentProfile, raw);
  return write(state.store, async (tx) => {
    const kind = paused ? "agent.profile.pause" : "agent.profile.resume";
    const receipt = await requestFor(tx, actor, key, kind, { id, ...input });
    const row = await profileFor(tx, id);
    if (receipt.existing) return profileView(state, row);
    if (row.revision !== input.expectedRevision)
      throw new DomainError("REVISION_CONFLICT", "Agent profile changed", 409);
    await assertNotBusy(tx, id);
    if (!paused)
      await scopeRevisions(state, tx, actor, {
        projectId: row.projectId,
        environmentId: row.environmentId,
        expectedProjectRevision: row.projectRevision,
        expectedEnvironmentRevision: row.environmentRevision,
      });
    const next = { ...row, paused, revision: row.revision + 1, updatedAt: state.now() };
    next.hash = profileHash(next, next.toolPolicy);
    await tx.update(schema.agentProfiles).set(next).where(eq(schema.agentProfiles.id, id));
    await recordRequest(tx, state.request, key, receipt.digest, id, kind);
    await appendAudit(tx, actor, row.projectId, kind, `Changed admission for profile ${id}`);
    return profileView(state, next);
  });
}
