import {
  AGENT_DEFAULTS,
  AGENT_PROVIDERS,
  AGENT_ROLES,
  AgentConversationOptions,
  type AgentConversationOptionsView,
  type AgentConversationScopeInput,
} from "@godseye/contracts";
import { schema } from "@godseye/store";
import { readControls } from "./agent-controls.js";
import { subscriptionCatalog } from "./agents-billing.js";
import {
  activeTargets,
  CONVERSATION_LIMITS,
  CONVERSATION_ROLE,
  CREDENTIAL_KINDS,
  credentialFor,
  platformBudgeted,
  type ScopeTarget,
  scopeCandidates,
} from "./agents-conversation-scope.js";
import { assertAffordable, modelCatalog } from "./agents-pricing.js";
import type { AgentState } from "./agents-state.js";
import { DomainError } from "./errors.js";
import { type Actor, assertOwner } from "./policy.js";

type Role = (typeof AGENT_ROLES)[number];
type Option = AgentConversationOptionsView["scopes"][number];

/** True when the default conversation limits can afford one attempt at this price. */
function affordable(price: Parameters<typeof assertAffordable>[1]) {
  try {
    assertAffordable(CONVERSATION_LIMITS, price);
    return true;
  } catch (error) {
    if (error instanceof DomainError && error.code === "AGENT_MODEL_UNAFFORDABLE") return false;
    throw error;
  }
}

/**
 * What the "new conversation" panel may offer, and the facts that explain what it cannot:
 * reviewed prices and subscription allowlist, keys per scope (as booleans), the kill switch and
 * the platform budget rule. Advisory: creation and every turn re-check all of it.
 */
export async function conversationOptions(
  state: AgentState,
  actor: Actor,
  requestedRole?: string,
): Promise<AgentConversationOptionsView> {
  assertOwner(actor);
  const role: Role = AGENT_ROLES.find((value) => value === requestedRole) ?? CONVERSATION_ROLE;
  const db = state.store.db;
  const targets = await activeTargets(state, db, actor);
  const catalog = await modelCatalog(db, state.now());
  const budgets = new Map<string, boolean>();
  const budgeted = async (projectId: string) => {
    if (!budgets.has(projectId)) budgets.set(projectId, await platformBudgeted(db, projectId));
    return budgets.get(projectId) === true;
  };
  const option = async (scope: AgentConversationScopeInput): Promise<Option> => {
    const candidates = scopeCandidates(targets, scope);
    const profileScope = scope.kind === "platform" ? "platform" : "environment";
    const credentials = [];
    for (const kind of CREDENTIAL_KINDS) {
      const target: ScopeTarget | undefined = candidates.find((t) =>
        credentialFor(state, t, role, profileScope, kind.provider, kind.billing),
      );
      if (!target) continue;
      const needsBudget = profileScope === "platform" && kind.billing === "api";
      credentials.push({
        ...kind,
        projectId: target.projectId,
        environmentId: target.environmentId,
        budgeted: needsBudget ? await budgeted(target.projectId) : true,
      });
    }
    return { scope, credentials };
  };
  const scopes: Option[] = [await option({ kind: "platform" })];
  for (const projectId of [...new Set(targets.map((t) => t.projectId))]) {
    scopes.push(await option({ kind: "project", projectId }));
    for (const target of targets.filter((t) => t.projectId === projectId))
      scopes.push(
        await option({
          kind: "environment",
          projectId,
          environmentId: target.environmentId,
        }),
      );
  }
  const profiles = await db.select({ id: schema.agentProfiles.id }).from(schema.agentProfiles);
  return AgentConversationOptions.parse({
    role,
    runtime: state.provider?.qualified ? "available" : "unconfigured",
    paused: (await readControls(db)).paused,
    providers: [...AGENT_PROVIDERS],
    models: [
      ...catalog.map((entry) => ({
        provider: entry.provider,
        billing: "api" as const,
        model: entry.model,
        inputMicrosPerMillion: entry.inputMicrosPerMillion,
        outputMicrosPerMillion: entry.outputMicrosPerMillion,
        expiresAt: entry.expiresAt,
        affordable: affordable(entry),
      })),
      ...subscriptionCatalog().map((entry) => ({
        ...entry,
        billing: "subscription" as const,
        affordable: true,
      })),
    ],
    scopes,
    profiles: { used: profiles.length, max: AGENT_DEFAULTS.maxProfiles },
  });
}
