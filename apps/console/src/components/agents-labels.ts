import {
  AGENT_PROVIDERS,
  type AgentModelOptionView,
  type AgentProfileView,
  type AgentProviderName,
  type ProjectDTO,
} from "@godseye/contracts";
import { ordinaryEnvironment } from "@/lib/environment-labels";

export const AGENT_REFRESH_MS = 3000;
export const agentRoleLabels = {
  operations: "Opérations",
  security: "Sécurité",
  "research-marketing": "Recherche & marketing",
} as const;
export const agentStateLabels = {
  queued: "En file",
  running: "En cours",
  cancel_requested: "Arrêt demandé",
  succeeded: "Terminée",
  failed: "Échec",
  cancelled: "Annulée",
  unknown: "Résultat incertain",
  reconciling: "Vérification en cours",
} as const;
export const agentProviderLabels: Record<AgentProviderName, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  mistral: "Mistral",
  openrouter: "OpenRouter",
};
/** Owner-facing caveats per provider (ADR-026). */
export const agentProviderNotes: Partial<Record<AgentProviderName, string>> = {
  openrouter:
    "Les requêtes transitent par un intermédiaire tiers (OpenRouter) avant le fournisseur du modèle ; le prix effectif dépend du fournisseur routé.",
};
/** Selectable pairs: a reviewed price exists and has not expired yet. */
export function agentModelCatalog(catalog: AgentModelOptionView[], now = Date.now()) {
  return catalog.filter((option) => Date.parse(option.expiresAt) > now);
}
export function agentCatalogProviders(catalog: AgentModelOptionView[]): AgentProviderName[] {
  return AGENT_PROVIDERS.filter((provider) => catalog.some((o) => o.provider === provider));
}
export function agentProviderModels(catalog: AgentModelOptionView[], provider: AgentProviderName) {
  return catalog.filter((option) => option.provider === provider).map((option) => option.model);
}
/** Profiles stored before ADR-026 carry no provider: they are OpenAI. */
export const agentProfileProvider = (profile: Pick<AgentProfileView, "provider">) =>
  profile.provider ?? "openai";
export const agentModelLabel = (profile: Pick<AgentProfileView, "provider" | "model">) =>
  `${agentProviderLabels[agentProfileProvider(profile)]} · ${profile.model}`;
export function parseAgentProvider(value: unknown): AgentProviderName | undefined {
  return AGENT_PROVIDERS.find((provider) => provider === value);
}
export type AgentPost = (path: string, body: unknown, method?: "POST" | "PUT") => Promise<unknown>;
export const agentMoney = (micros: number) =>
  new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 3,
  }).format(micros / 1_000_000);

export function agentEnvironments(project: ProjectDTO) {
  if (project.status === "suspended") return [];
  return project.environments.filter(
    (environment) =>
      ordinaryEnvironment(environment) &&
      !["suspended", "unknown", "quarantined", "expired"].includes(environment.status) &&
      (!environment.expiresAt || Date.parse(environment.expiresAt) > Date.now()),
  );
}

export function agentProfileScope(profile: AgentProfileView, projects: ProjectDTO[]) {
  const project = projects.find((row) => row.id === profile.projectId);
  const environment = project?.environments.find((row) => row.id === profile.environmentId);
  return {
    project,
    environment,
    label: `${project?.name ?? "Projet indisponible"} · ${environment?.name ?? "Environnement indisponible"}`,
  };
}
