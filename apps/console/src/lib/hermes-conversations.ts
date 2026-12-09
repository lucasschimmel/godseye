/**
 * Availability of models and scopes in the "new conversation" panel (ADR-028). Pure helpers: the
 * server re-checks everything at creation and on every turn; these only explain what it would say.
 */
import type {
  AgentBillingMode,
  AgentConversationOptionsView,
  AgentConversationScopeInput,
  AgentConversationView,
  AgentProviderName,
  ProjectDTO,
} from "@godseye/contracts";
import { agentBillingLabels, agentMoney, agentProviderLabels } from "../components/agents-labels";

type ModelOption = AgentConversationOptionsView["models"][number];
type ScopeOption = AgentConversationOptionsView["scopes"][number];
type Credential = ScopeOption["credentials"][number];

/** Stable select value of a model choice. */
export const modelKey = (m: { provider: string; billing: string; model: string }) =>
  `${m.provider}|${m.billing}|${m.model}`;
/** Stable select value of a scope. */
export function scopeKey(scope: AgentConversationScopeInput): string {
  if (scope.kind === "platform") return "platform";
  if (scope.kind === "project") return `project|${scope.projectId}`;
  return `environment|${scope.projectId}|${scope.environmentId}`;
}

export const PRICE_CATALOG_HINT =
  "aucun tarif revu : appliquez le catalogue (Usage → Catalogue tarifaire revu)";

/** "0,10 $ / 0,50 $ par M de jetons" or "inclus dans l’abonnement". */
export function modelPriceLabel(model: ModelOption): string {
  if (model.billing === "subscription") return "inclus dans l’abonnement ChatGPT";
  if (model.inputMicrosPerMillion === undefined || model.outputMicrosPerMillion === undefined)
    return "tarif inconnu";
  return `${agentMoney(model.inputMicrosPerMillion)} / ${agentMoney(
    model.outputMicrosPerMillion,
  )} par M de jetons`;
}

function credentialOf(scope: ScopeOption, provider: AgentProviderName, billing: AgentBillingMode) {
  return scope.credentials.find((c) => c.provider === provider && c.billing === billing);
}

/**
 * Why this model cannot run in this scope, or null when it can. The order is the order in which
 * the owner can fix things: runtime, kill switch, price ceiling, key, then the platform budget.
 */
export function unavailableReason(
  options: Pick<AgentConversationOptionsView, "runtime" | "paused">,
  model: ModelOption,
  scope: ScopeOption,
): string | null {
  if (options.runtime !== "available") return "runtime Hermes non connecté";
  if (options.paused) return "admission en pause (interrupteur général)";
  if (!model.affordable) return "plafond par message trop bas pour ce modèle";
  const credential = credentialOf(scope, model.provider, model.billing);
  const provider = agentProviderLabels[model.provider];
  const billing = model.billing === "subscription" ? "abonnement ChatGPT" : `clé API ${provider}`;
  if (!credential)
    return scope.scope.kind === "platform"
      ? `aucune ${billing} liée en portée plateforme`
      : `aucune ${billing} liée à ce périmètre`;
  if (!credential.budgeted) return "budget requis sur le projet d’ancrage";
  return null;
}

export interface ModelGroup {
  provider: AgentProviderName;
  label: string;
  /** Set when the provider offers nothing: the reason is shown instead of models. */
  empty: string | null;
  models: { key: string; label: string; option: ModelOption; usable: boolean }[];
}
/**
 * Every provider, in fixed order, with its models; a model is "usable" when at least one scope can
 * run it. A provider without any reviewed price or subscription model says so instead of vanishing.
 */
export function modelGroups(options: AgentConversationOptionsView): ModelGroup[] {
  const usable = (model: ModelOption) =>
    options.scopes.some((scope) => unavailableReason(options, model, scope) === null);
  return options.providers.map((provider) => {
    const models = options.models
      .filter((m) => m.provider === provider)
      .map((option) => ({
        key: modelKey(option),
        option,
        usable: usable(option),
        label: `${option.model} · ${agentBillingLabels[option.billing]} · ${modelPriceLabel(option)}`,
      }));
    return {
      provider,
      label: agentProviderLabels[provider],
      empty: models.length ? null : PRICE_CATALOG_HINT,
      models,
    };
  });
}

export interface ScopeChoice {
  key: string;
  scope: AgentConversationScopeInput;
  label: string;
  /** Project heading the choice belongs to (absent for the platform). */
  group: string | null;
  reason: string | null;
  /** "via Projet · env" when the server will record the conversation in another place. */
  anchor: string | null;
}
function environmentLabel(projects: ProjectDTO[], projectId: string, environmentId: string) {
  const project = projects.find((p) => p.id === projectId);
  const environment = project?.environments.find((e) => e.id === environmentId);
  return `${project?.name ?? "Projet"} · ${environment?.name ?? "environnement"}`;
}
/** Every scope the server listed, explained for one chosen model. */
export function scopeChoices(
  options: AgentConversationOptionsView,
  projects: ProjectDTO[],
  model: ModelOption | undefined,
): ScopeChoice[] {
  return options.scopes.map((option) => {
    const { scope } = option;
    const credential: Credential | undefined = model
      ? credentialOf(option, model.provider, model.billing)
      : undefined;
    const project =
      scope.kind === "platform" ? undefined : projects.find((p) => p.id === scope.projectId);
    const label =
      scope.kind === "platform"
        ? "Tous les projets (lecture seule)"
        : scope.kind === "project"
          ? "Projet entier"
          : (environmentLabel(projects, scope.projectId, scope.environmentId).split(" · ")[1] ??
            "environnement");
    const anchor =
      credential && scope.kind !== "environment"
        ? `via ${environmentLabel(projects, credential.projectId, credential.environmentId)}`
        : null;
    return {
      key: scopeKey(scope),
      scope,
      label,
      group: scope.kind === "platform" ? null : (project?.name ?? "Projet"),
      reason: model ? unavailableReason(options, model, option) : "choisissez d’abord un modèle",
      anchor,
    };
  });
}

/** The first usable model, then the first scope that can run it: a sensible starting point. */
export function defaultChoice(options: AgentConversationOptionsView) {
  for (const model of options.models)
    for (const scope of options.scopes)
      if (unavailableReason(options, model, scope) === null)
        return { model: modelKey(model), scope: scopeKey(scope.scope) };
  return { model: options.models[0] ? modelKey(options.models[0]) : "", scope: "" };
}

/** "Tous les projets" or "Projet · environnement" for a conversation. */
export function conversationScopeLabel(
  conversation: Pick<AgentConversationView, "scope" | "projectId" | "environmentId">,
  projects: ProjectDTO[],
): string {
  if (conversation.scope === "platform") return "Tous les projets";
  return environmentLabel(projects, conversation.projectId, conversation.environmentId);
}
/** "Anthropic · claude-haiku-5-5" for a conversation, when its profile is known. */
export function conversationModelLabel(
  conversation: Pick<AgentConversationView, "provider" | "model">,
): string {
  return conversation.provider && conversation.model
    ? `${agentProviderLabels[conversation.provider]} · ${conversation.model}`
    : "Modèle inconnu";
}

/** A conversation title from its first message: one line, at most 120 characters. */
export function titleFrom(message: string): string {
  const line = message.trim().split(/\r?\n/)[0]?.trim() ?? "";
  return (line.length > 120 ? `${line.slice(0, 117)}…` : line) || "Nouvelle conversation";
}
