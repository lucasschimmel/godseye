import {
  AGENT_ROLES,
  type AgentConversationOptionsView,
  type AgentConversationView,
  type AgentProfileView,
} from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "@/lib/api";
import { modelGroups, modelKey, unavailableReason } from "@/lib/hermes-conversations";
import type { AgentPost } from "./agents-labels";
import { Button } from "./ui/button";

/**
 * Model of an open conversation: switch between turns within the same scope, or resume a
 * conversation whose server-owned profile was re-pinned (same model, current revisions).
 */
export function AgentsChatModel({
  conversation,
  profile,
  readOnly,
  post,
  disabled,
}: {
  conversation: AgentConversationView;
  profile: AgentProfileView | undefined;
  readOnly: boolean;
  post: AgentPost;
  disabled: boolean;
}) {
  const formId = useId();
  const role = AGENT_ROLES.find((value) => value === conversation.role) ?? "operations";
  const options = useQuery({
    queryKey: ["agent-conversation-options", role],
    queryFn: () => api<AgentConversationOptionsView>(`/agents/conversations/options?role=${role}`),
    refetchInterval: 15000,
  });
  const [choice, setChoice] = useState("");
  const [failure, setFailure] = useState("");
  const data = options.data;
  const scope = data?.scopes.find((option) =>
    conversation.scope === "platform"
      ? option.scope.kind === "platform"
      : option.scope.kind === "environment" &&
        option.scope.projectId === conversation.projectId &&
        option.scope.environmentId === conversation.environmentId,
  );
  const current =
    conversation.provider && conversation.billing && conversation.model
      ? modelKey({
          provider: conversation.provider,
          billing: conversation.billing,
          model: conversation.model,
        })
      : "";
  const selected = choice || current;
  const target = data?.models.find((m) => modelKey(m) === selected);
  const reason = data && target && scope ? unavailableReason(data, target, scope) : null;
  // A server-owned profile is re-pinned by choosing its own model again; an owner profile is not.
  const resumable = readOnly && profile?.origin === "conversation" && !profile.paused;
  async function change(key: string) {
    const model = data?.models.find((m) => modelKey(m) === key);
    if (!model) return;
    setFailure("");
    try {
      await post(`/agents/conversations/${conversation.id}/model`, {
        provider: model.provider,
        billing: model.billing,
        model: model.model,
        expectedRevision: conversation.revision,
      });
      setChoice("");
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Le modèle n’a pas été changé.");
    }
  }
  if (!data || !scope) return null;
  return (
    <div className="chat-model">
      <label htmlFor={`${formId}-model`}>
        Modèle de la conversation
        <select
          id={`${formId}-model`}
          value={selected}
          onChange={(event) => setChoice(event.target.value)}
          disabled={disabled}
        >
          {modelGroups(data).map((group) => (
            <optgroup key={group.provider} label={group.label}>
              {group.empty ? (
                <option disabled value="">
                  {group.label} — {group.empty}
                </option>
              ) : (
                group.models.map((entry) => {
                  const why = unavailableReason(data, entry.option, scope);
                  return (
                    <option key={entry.key} value={entry.key} disabled={!!why}>
                      {entry.label}
                      {why ? ` — ${why}` : ""}
                    </option>
                  );
                })
              )}
            </optgroup>
          ))}
        </select>
      </label>
      <Button
        variant="outline"
        disabled={disabled || !target || !!reason || selected === current}
        onClick={() => void change(selected)}
      >
        Changer de modèle
      </Button>
      {resumable && (
        <Button disabled={disabled || !current} onClick={() => void change(current)}>
          Reprendre la conversation
        </Button>
      )}
      {readOnly && !resumable && (
        <p className="agents-notice">
          Ce profil a changé ou est en pause. L’historique reste disponible ; ouvrez une nouvelle
          conversation.
        </p>
      )}
      {failure && (
        <p className="agents-notice" role="alert">
          {failure}
        </p>
      )}
    </div>
  );
}
