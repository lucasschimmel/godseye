import {
  AGENT_ROLES,
  type AgentChatGrounding,
  AgentConversationDetail,
  type AgentConversationOptionsView,
  type ProjectDTO,
} from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "@/lib/api";
import {
  defaultChoice,
  modelGroups,
  modelKey,
  scopeChoices,
  titleFrom,
} from "@/lib/hermes-conversations";
import { GroundingSelect } from "./agents-chat-grounding";
import {
  type AgentPost,
  agentProviderNotes,
  agentRoleLabels,
  agentSubscriptionNotes,
} from "./agents-labels";
import { Disclosure } from "./ds/layout";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

type Role = (typeof AGENT_ROLES)[number];

/**
 * "New conversation" (ADR-028): pick the model, then what it is about, then write. Every model and
 * scope is listed; the ones that cannot run say why. The conversation is created on first send.
 */
export function AgentsChatNew({
  projects,
  post,
  disabled,
  initialInput,
  initialGrounding,
  onCreated,
}: {
  projects: ProjectDTO[];
  post: AgentPost;
  disabled: boolean;
  initialInput?: string;
  initialGrounding?: AgentChatGrounding;
  onCreated: (id: string) => void;
}) {
  const formId = useId();
  const [role, setRole] = useState<Role>("operations");
  const options = useQuery({
    queryKey: ["agent-conversation-options", role],
    queryFn: () => api<AgentConversationOptionsView>(`/agents/conversations/options?role=${role}`),
    refetchInterval: 15000,
  });
  const [model, setModel] = useState("");
  const [scope, setScope] = useState("");
  const [message, setMessage] = useState(initialInput ?? "");
  const [grounding, setGrounding] = useState<AgentChatGrounding | null>(initialGrounding ?? null);
  const [failure, setFailure] = useState("");
  const [sending, setSending] = useState(false);
  if (!options.data)
    return (
      <div className="chat-empty">
        <h3>Nouvelle conversation</h3>
        <p className="muted">
          {options.isError ? "Les choix disponibles n’ont pas pu être lus." : "Chargement…"}
        </p>
      </div>
    );
  const data = options.data;
  const fallback = defaultChoice(data);
  const chosenModel = data.models.find((m) => modelKey(m) === (model || fallback.model));
  const scopes = scopeChoices(data, projects, chosenModel);
  const chosenScope =
    scopes.find((s) => s.key === (scope || fallback.scope)) ?? scopes.find((s) => !s.reason);
  const platform = chosenScope?.scope.kind === "platform";
  const effectiveGrounding = grounding ?? (platform ? "platform" : "none");
  const ready = !!chosenModel && !!chosenScope && !chosenScope.reason && !!message.trim();
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!chosenModel || !chosenScope || chosenScope.reason) return;
    setFailure("");
    setSending(true);
    try {
      const created = AgentConversationDetail.parse(
        await post("/agents/conversations", {
          scope: chosenScope.scope,
          ...(role !== "operations" ? { role } : {}),
          provider: chosenModel.provider,
          billing: chosenModel.billing,
          model: chosenModel.model,
          title: titleFrom(message),
        }),
      );
      const id = created.conversation.id;
      onCreated(id);
      await post(`/agents/conversations/${id}/turns`, {
        input: message,
        expectedRevision: created.conversation.revision,
        ...(effectiveGrounding !== "none" ? { grounding: effectiveGrounding } : {}),
      });
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "La conversation n’a pas été créée.");
    } finally {
      setSending(false);
    }
  }
  const off = disabled || sending;
  return (
    <form
      className="chat-new"
      aria-label="Nouvelle conversation"
      onSubmit={(event) => void submit(event)}
    >
      <h3>Nouvelle conversation</h3>
      <label htmlFor={`${formId}-model`}>
        Modèle
        <select
          id={`${formId}-model`}
          value={chosenModel ? modelKey(chosenModel) : ""}
          onChange={(event) => setModel(event.target.value)}
          disabled={off}
        >
          {modelGroups(data).map((group) => (
            <optgroup key={group.provider} label={group.label}>
              {group.empty ? (
                <option disabled value="">
                  {group.label} — {group.empty}
                </option>
              ) : (
                group.models.map((entry) => (
                  <option key={entry.key} value={entry.key}>
                    {entry.label}
                    {entry.usable ? "" : " — aucune clé utilisable"}
                  </option>
                ))
              )}
            </optgroup>
          ))}
        </select>
      </label>
      {chosenModel && agentProviderNotes[chosenModel.provider] && (
        <p className="muted small">{agentProviderNotes[chosenModel.provider]}</p>
      )}
      {chosenModel?.billing === "subscription" && (
        <ul className="muted small">
          {agentSubscriptionNotes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      <label htmlFor={`${formId}-scope`}>
        Périmètre
        <select
          id={`${formId}-scope`}
          value={chosenScope?.key ?? ""}
          onChange={(event) => setScope(event.target.value)}
          disabled={off}
        >
          {scopes
            .filter((choice) => !choice.group)
            .map((choice) => (
              <option key={choice.key} value={choice.key} disabled={!!choice.reason}>
                {choice.label}
                {choice.reason ? ` — ${choice.reason}` : ""}
              </option>
            ))}
          {[...new Set(scopes.flatMap((choice) => (choice.group ? [choice.group] : [])))].map(
            (group) => (
              <optgroup key={group} label={group}>
                {scopes
                  .filter((choice) => choice.group === group)
                  .map((choice) => (
                    <option key={choice.key} value={choice.key} disabled={!!choice.reason}>
                      {choice.label}
                      {choice.reason ? ` — ${choice.reason}` : ""}
                    </option>
                  ))}
              </optgroup>
            ),
          )}
        </select>
      </label>
      {chosenScope?.anchor && <p className="muted small">Enregistrée {chosenScope.anchor}.</p>}
      {platform && (
        <p className="muted small">
          Tous les projets : Hermès répond en lecture seule, sans outils ni proposition d’action,
          avec sa propre clé « plateforme » et le budget du projet d’ancrage.
        </p>
      )}
      <Disclosure label="Avancé">
        <label htmlFor={`${formId}-role`}>
          Rôle
          <select
            id={`${formId}-role`}
            value={role}
            onChange={(event) => setRole(event.target.value as Role)}
            disabled={off}
          >
            {AGENT_ROLES.map((value) => (
              <option key={value} value={value}>
                {agentRoleLabels[value]}
              </option>
            ))}
          </select>
        </label>
        <p className="muted small">
          Un message = un appel au modèle, 1 024 jetons de sortie au plus, 2 minutes, réservation de
          0,01 $ au plus. Les outils s’activent sur le profil, dans la vue Profils.
        </p>
      </Disclosure>
      <label htmlFor={`${formId}-message`}>
        Message à Hermès
        <Textarea
          id={`${formId}-message`}
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          required
          maxLength={8192}
          disabled={off}
          placeholder="Posez votre question…"
        />
      </label>
      <GroundingSelect
        id={`${formId}-grounding`}
        value={effectiveGrounding}
        onChange={setGrounding}
        disabled={off}
      />
      <div className="chat-compose-footer">
        <p className="muted">
          {chosenScope?.reason
            ? `Indisponible : ${chosenScope.reason}.`
            : "La conversation est créée à l’envoi du premier message."}
        </p>
        <Button disabled={off || !ready}>Envoyer</Button>
      </div>
      {(failure || data.profiles.used >= data.profiles.max) && (
        <p className="agents-notice" role="alert">
          {failure ||
            "Capacité de profils atteinte : choisissez un modèle et un périmètre déjà utilisés."}
        </p>
      )}
    </form>
  );
}
