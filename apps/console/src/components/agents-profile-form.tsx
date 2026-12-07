import {
  AgentLimits,
  type AgentOverviewView,
  type AgentProfileView,
  ConfigureAgentProfile,
  CreateAgentProfile,
  type ProjectDTO,
} from "@godseye/contracts";
import { useState } from "react";
import { environmentLabel } from "@/lib/environment-labels";
import { AgentsBillingField, AgentsSubscriptionNote } from "./agents-billing-fields";
import {
  type AgentPost,
  agentBillingModes,
  agentEnvironments,
  agentFormProviders,
  agentModelCatalog,
  agentProfileBilling,
  agentProfileProvider,
  agentProviderLabels,
  agentProviderModels,
  agentProviderNotes,
  agentRoleLabels,
  agentSubscriptionModels,
  parseAgentProvider,
} from "./agents-labels";
import { AgentsToolsFields, toolPolicyFromForm } from "./agents-tools-fields";
import { Field, FieldGrid, FormActions } from "./ds/layout";
import { EmptyState } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

/**
 * Creates a profile (no `profile`) or reconfigures one. Rendered inside a disclosure on the
 * Profils view or inside the profile card, so it carries no card chrome of its own.
 */
export function AgentsProfileForm({
  overview,
  projects,
  disabled,
  post,
  profile,
}: {
  overview: AgentOverviewView;
  projects: ProjectDTO[];
  disabled: boolean;
  post: AgentPost;
  profile?: AgentProfileView;
}) {
  const [projectId, setProjectId] = useState(profile?.projectId ?? "");
  const [environmentId, setEnvironmentId] = useState(profile?.environmentId ?? "");
  const [problem, setProblem] = useState("");
  const [saved, setSaved] = useState(false);
  const catalog = agentModelCatalog(overview.catalog);
  const providers = agentFormProviders(catalog, overview.subscriptionModels);
  const [provider, setProvider] = useState(
    profile ? agentProfileProvider(profile) : (providers[0] ?? "openai"),
  );
  const [chosenBilling, setBilling] = useState(profile ? agentProfileBilling(profile) : "api");
  // A provider without subscription billing always uses its API key.
  const billing = agentBillingModes(provider).includes(chosenBilling) ? chosenBilling : "api";
  const subscription = billing === "subscription";
  const models = subscription
    ? agentSubscriptionModels(overview.subscriptionModels, provider)
    : agentProviderModels(catalog, provider);
  const providerNote = agentProviderNotes[provider];
  const candidates = projects.filter((row) => agentEnvironments(row).length > 0);
  const project =
    candidates.find((row) => row.id === projectId) ?? (profile ? undefined : candidates[0]);
  const environments = project ? agentEnvironments(project) : [];
  const environment =
    environments.find((row) => row.id === environmentId) ?? (profile ? undefined : environments[0]);
  if (!project || !environment)
    return (
      <EmptyState
        title="Aucun environnement admissible"
        description="Créez un projet ou levez sa suspension. Les environnements de restauration, expirés ou protégés ne peuvent pas recevoir de profil actif."
      />
    );
  const defaults = profile?.limits ?? overview.defaults;
  const prefix = profile?.id ?? "new-agent";
  return (
    <section
      className="ds-form agents-profile-form"
      aria-label={profile ? "Configuration du profil" : "Nouveau profil Hermès"}
    >
      {!profile && (
        <FieldGrid pairs>
          <Field id={`${prefix}-project`} label="Projet du profil">
            <select
              id={`${prefix}-project`}
              value={project.id}
              disabled={disabled}
              onChange={(event) => {
                setProjectId(event.target.value);
                setEnvironmentId("");
                setSaved(false);
              }}
            >
              {candidates.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
            </select>
          </Field>
          <Field id={`${prefix}-environment`} label="Environnement du profil">
            <select
              id={`${prefix}-environment`}
              value={environment.id}
              disabled={disabled}
              onChange={(event) => {
                setEnvironmentId(event.target.value);
                setSaved(false);
              }}
            >
              {environments.map((row) => (
                <option key={row.id} value={row.id}>
                  {environmentLabel(row)} · {row.name}
                </option>
              ))}
            </select>
          </Field>
        </FieldGrid>
      )}
      <form
        className="ds-form"
        key={`${prefix}:${project.revision}:${environment.id}:${environment.revision}:${profile?.revision ?? 0}`}
        aria-label={profile ? "Enregistrer la configuration Hermès" : "Créer un profil Hermès"}
        onSubmit={async (event) => {
          event.preventDefault();
          setSaved(false);
          const data = new FormData(event.currentTarget);
          let toolPolicy: ReturnType<typeof toolPolicyFromForm>;
          try {
            toolPolicy = toolPolicyFromForm(data);
          } catch {
            setProblem("Vérifiez les outils sélectionnés et leurs plafonds.");
            return;
          }
          const limits = AgentLimits.safeParse({
            maxOutputTokens: Number(data.get("maxOutputTokens")),
            timeoutSeconds: Number(data.get("timeoutSeconds")),
            maxCostMicros: Math.round(Number(data.get("maxCost")) * 1_000_000),
            maxTurns: toolPolicy ? Number(data.get("tools-model-requests")) : 1,
            maxRequests: toolPolicy ? Number(data.get("tools-model-requests")) : 1,
          });
          if (!limits.success) {
            setProblem("Vérifiez les plafonds de sortie, de durée et de réservation.");
            return;
          }
          const selectedProvider = parseAgentProvider(data.get("provider"));
          if (!selectedProvider) {
            setProblem("Choisissez un fournisseur dont un modèle a un prix revu.");
            return;
          }
          const configuration = {
            provider: selectedProvider,
            billing,
            model: String(data.get("model")),
            limits: limits.data,
            toolPolicy,
            expectedProjectRevision: project.revision,
            expectedEnvironmentRevision: environment.revision,
          };
          const parsed = profile
            ? ConfigureAgentProfile.safeParse({
                ...configuration,
                expectedRevision: profile.revision,
              })
            : CreateAgentProfile.safeParse({
                ...configuration,
                projectId: project.id,
                environmentId: environment.id,
                role: String(data.get("role")),
              });
          if (!parsed.success) {
            setProblem("Vérifiez le rôle et le modèle sélectionnés.");
            return;
          }
          setProblem("");
          try {
            await post(
              profile ? `/agents/profiles/${profile.id}/configure` : "/agents/profiles",
              parsed.data,
            );
            setSaved(true);
          } catch {
            setProblem(
              "Le profil n’a pas été confirmé. Consultez le message de l’action puis actualisez.",
            );
          }
        }}
      >
        <fieldset
          className="ds-form agents-plain-fieldset"
          disabled={disabled}
          onChange={() => setSaved(false)}
        >
          <FieldGrid pairs>
            {!profile && (
              <Field id={`${prefix}-role`} label="Rôle du profil">
                <select id={`${prefix}-role`} name="role" defaultValue={overview.roles[0]}>
                  {overview.roles.map((role) => (
                    <option key={role} value={role}>
                      {agentRoleLabels[role]}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field id={`${prefix}-provider`} label="Fournisseur du modèle" hint={providerNote}>
              <select
                id={`${prefix}-provider`}
                name="provider"
                value={provider}
                onChange={(event) => {
                  const next = parseAgentProvider(event.target.value);
                  if (next) setProvider(next);
                }}
              >
                {(providers.includes(provider) ? providers : [provider, ...providers]).map(
                  (value) => (
                    <option key={value} value={value}>
                      {agentProviderLabels[value]}
                    </option>
                  ),
                )}
              </select>
            </Field>
            <AgentsBillingField
              prefix={prefix}
              provider={provider}
              billing={billing}
              onChange={setBilling}
            />
            <Field
              id={`${prefix}-model`}
              label="Modèle"
              hint={
                subscription
                  ? "Modèles revus de l’abonnement ChatGPT ; aucun prix au token n’est appliqué."
                  : models.length === 0
                    ? "Aucun modèle de ce fournisseur n’a de prix revu et non expiré. Enregistrez d’abord un prix revu pour ce modèle."
                    : "Seul le skill de contexte versionné est chargé."
              }
            >
              <select
                key={`${provider}:${billing}`}
                id={`${prefix}-model`}
                name="model"
                defaultValue={
                  profile &&
                  agentProfileProvider(profile) === provider &&
                  agentProfileBilling(profile) === billing
                    ? profile.model
                    : models[0]
                }
              >
                {models.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
            </Field>
          </FieldGrid>
          {subscription && <AgentsSubscriptionNote />}
          <FieldGrid dense>
            <Field id={`${prefix}-tokens`} label="Plafond de sortie (tokens)">
              <Input
                id={`${prefix}-tokens`}
                name="maxOutputTokens"
                type="number"
                min={32}
                max={2048}
                required
                defaultValue={defaults.maxOutputTokens}
              />
            </Field>
            <Field id={`${prefix}-timeout`} label="Durée maximale (secondes)">
              <Input
                id={`${prefix}-timeout`}
                name="timeoutSeconds"
                type="number"
                min={5}
                max={300}
                required
                defaultValue={defaults.timeoutSeconds}
              />
            </Field>
            <Field
              id={`${prefix}-cost`}
              label="Réservation maximale par tâche (USD)"
              hint={
                subscription
                  ? "Sans objet avec l’abonnement ChatGPT : aucune somme n’est réservée (valeur conservée pour le contrat)."
                  : "Protège le budget ; ce n’est pas une facture du fournisseur."
              }
            >
              <Input
                id={`${prefix}-cost`}
                name="maxCost"
                type="number"
                min={0.001}
                max={0.1}
                step={0.001}
                required
                defaultValue={defaults.maxCostMicros / 1_000_000}
              />
            </Field>
          </FieldGrid>
          <AgentsToolsFields
            key={`${profile?.id ?? "new"}:${profile?.revision ?? 0}`}
            mode="profile"
            profile={profile}
            policy={profile?.toolPolicy}
            disabled={disabled}
          />
          <FormActions note="Sans outils, une tâche fait une seule requête modèle.">
            <Button type="submit" disabled={models.length === 0}>
              {profile ? "Enregistrer la configuration" : "Créer le profil"}
            </Button>
          </FormActions>
        </fieldset>
      </form>
      {problem && (
        <p role="alert" className="agents-problem">
          {problem}
        </p>
      )}
      {saved && (
        <p role="status" className="success-message">
          Profil enregistré. Son runtime doit être disponible avant un lancement.
        </p>
      )}
    </section>
  );
}
