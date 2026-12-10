import type {
  AgentChatGrounding,
  AgentConversationDetailView,
  AgentConversationView,
  AgentProfileView,
  AgentTaskToolSelection,
  ProjectDTO,
} from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useId, useState } from "react";
import { api } from "@/lib/api";
import { conversationModelLabel, conversationScopeLabel } from "@/lib/hermes-conversations";
import { GroundingSelect } from "./agents-chat-grounding";
import { AgentsChatModel } from "./agents-chat-model";
import { AgentsChatNew } from "./agents-chat-new";
import { AgentsChatOutputs } from "./agents-chat-outputs";
import { useAgentChatStream } from "./agents-chat-stream";
import { AgentsChatTranscript } from "./agents-chat-transcript";
import { type AgentPost, agentProfileScope } from "./agents-labels";
import { AgentsToolsFields, toolGrantFromForm } from "./agents-tools-fields";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

/** Selection value of the "new conversation" panel in the sidebar. */
const NEW = "new";

/**
 * Hermès chat (ADR-028): a conversation list with "Nouvelle conversation" on top; a new
 * conversation picks its model and scope, an open one can switch model between turns.
 */
export function AgentsChat({
  profiles,
  projects,
  post,
  disabled,
  fresh,
  toolsAvailable = false,
  initialInput,
  initialGrounding,
}: {
  profiles: AgentProfileView[];
  projects: ProjectDTO[];
  post: AgentPost;
  disabled: boolean;
  fresh: boolean;
  toolsAvailable?: boolean;
  /** Seeds the composer draft (deep link from another screen). */
  initialInput?: string;
  /** Seeds the composer context choice (deep link from another screen). */
  initialGrounding?: AgentChatGrounding;
}) {
  // A deep link with a prefilled message opens the new-conversation panel.
  const [selected, select] = useState(initialInput ? NEW : "");
  const formId = useId();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [groundings, setGroundings] = useState<Record<string, AgentChatGrounding>>({});
  const [failure, setFailure] = useState("");
  const [sendIntentions, setSendIntentions] = useState<
    Record<
      string,
      {
        id: string;
        body: {
          input: string;
          expectedRevision: number;
          toolGrant?: AgentTaskToolSelection;
          grounding?: AgentChatGrounding;
        };
      }
    >
  >({});
  const list = useQuery({
    queryKey: ["agent-conversations"],
    queryFn: () => api<{ conversations: AgentConversationView[] }>("/agents/conversations"),
    refetchInterval: 5000,
    enabled: typeof window !== "undefined",
  });
  const creating = selected === NEW || (list.isSuccess && !list.data.conversations.length);
  const id = creating ? "" : selected || list.data?.conversations[0]?.id || "";
  const input = drafts[id] ?? "";
  const setInput = (value: string) => setDrafts((old) => ({ ...old, [id]: value }));
  const detail = useQuery({
    queryKey: ["agent-chat", id],
    queryFn: () => api<AgentConversationDetailView>(`/agents/conversations/${id}`),
    enabled: !!id,
    refetchInterval: 5000,
  });
  const conversation = detail.data?.conversation;
  const grounding = groundings[id] ?? (conversation?.scope === "platform" ? "platform" : "none");
  const setGrounding = (value: AgentChatGrounding) =>
    setGroundings((old) => ({ ...old, [id]: value }));
  const sendIntention = sendIntentions[id];
  const setSendIntention = (value: typeof sendIntention | null) =>
    setSendIntentions((old) => {
      if (value) return { ...old, [id]: value };
      const next = { ...old };
      delete next[id];
      return next;
    });
  const stream = useAgentChatStream(id, !!detail.data);
  const profile = profiles.find((p) => p.id === (conversation?.profileId ?? ""));
  const scope = profile ? agentProfileScope(profile, projects) : undefined;
  const readOnly =
    !profile ||
    profile.paused ||
    profile.hash !== conversation?.profileHash ||
    profile.revision !== conversation?.profileRevision ||
    profile.projectRevision !== scope?.project?.revision ||
    profile.environmentRevision !== scope?.environment?.revision;
  const busy =
    profile?.busy ||
    detail.data?.turns.some(
      (turn) => !["succeeded", "failed", "cancelled"].includes(turn.task.state),
    );
  const stale = list.isError || detail.isError;
  const retryingSend = sendIntention?.id === id && sendIntention.body.input === input;
  async function send(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!detail.data) return;
    setFailure("");
    let toolGrant: AgentTaskToolSelection | undefined;
    try {
      if (!retryingSend) toolGrant = toolGrantFromForm(new FormData(event.currentTarget));
    } catch {
      setFailure("Vérifiez les droits, plafonds et fichier copié de ce message.");
      return;
    }
    // A lost response may already have advanced the conversation revision.
    // Reuse its exact body so the shared idempotency key still identifies that same turn.
    const intention =
      retryingSend && sendIntention
        ? sendIntention
        : {
            id,
            body: {
              input,
              expectedRevision: detail.data.conversation.revision,
              ...(toolGrant ? { toolGrant } : {}),
              ...(grounding !== "none" ? { grounding } : {}),
            },
          };
    const frozen = structuredClone(intention);
    setSendIntention(frozen);
    try {
      await post(`/agents/conversations/${frozen.id}/turns`, frozen.body);
      setInput("");
      setSendIntention(null);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Le message n’a pas été confirmé.");
    }
  }
  const locked = disabled || !fresh || busy || readOnly;
  return (
    <section className="panel chat-center" aria-label="Chat Hermès">
      <div className="chat-layout">
        <aside className="chat-sidebar">
          <Button
            className="chat-new-button"
            variant={creating ? "default" : "outline"}
            onClick={() => select(NEW)}
            disabled={disabled || !fresh}
          >
            <Plus /> Nouvelle conversation
          </Button>
          <nav aria-label="Conversations">
            {list.data?.conversations.map((item) => (
              <button
                type="button"
                aria-pressed={!creating && item.id === id}
                key={item.id}
                onClick={() => select(item.id)}
              >
                {item.title}
                <small>
                  {conversationModelLabel(item)} · {conversationScopeLabel(item, projects)}
                </small>
              </button>
            ))}
          </nav>
        </aside>
        <div className="chat-main">
          {creating ? (
            <AgentsChatNew
              projects={projects}
              post={post}
              disabled={disabled || !fresh || stale}
              initialInput={initialInput}
              initialGrounding={initialGrounding}
              onCreated={select}
            />
          ) : detail.data && conversation ? (
            <>
              <div className="chat-heading">
                <div>
                  <h3>{conversation.title}</h3>
                  <p className="muted">
                    {conversationScopeLabel(conversation, projects)} ·{" "}
                    {conversationModelLabel(conversation)}
                  </p>
                </div>
                <div>
                  <p className="chat-connection" role="status" aria-label="État du flux">
                    {stream.status}
                  </p>
                  <button className="chat-reconnect" type="button" onClick={stream.reconnect}>
                    Reconnecter le flux
                  </button>
                </div>
              </div>
              <AgentsChatModel
                conversation={conversation}
                profile={profile}
                readOnly={readOnly}
                post={post}
                disabled={disabled || !fresh || stale || !!busy}
              />
              <AgentsChatTranscript detail={detail.data} disabled={disabled} post={post} />
              <form
                className="chat-compose"
                aria-label="Envoyer un message"
                onSubmit={(event) => void send(event)}
              >
                <label htmlFor={`${formId}-message`}>
                  Message à Hermès
                  <Textarea
                    id={`${formId}-message`}
                    value={input}
                    onChange={(event) => setInput(event.target.value)}
                    required
                    maxLength={8192}
                    disabled={locked || profile?.runtime !== "available"}
                    placeholder="Analyse, brouillon, question…"
                  />
                </label>
                {conversation.scope !== "platform" && (
                  <AgentsToolsFields
                    key={`${id}:${conversation.revision}`}
                    profile={profile}
                    mode="message"
                    available={toolsAvailable}
                    disabled={locked || retryingSend}
                  />
                )}
                <GroundingSelect
                  id={`${formId}-grounding`}
                  value={grounding}
                  onChange={setGrounding}
                  disabled={locked || retryingSend}
                />
                <div className="chat-compose-footer">
                  <p className="muted">
                    Un message = une réservation bornée. Les réponses en cours restent provisoires.
                  </p>
                  <Button
                    disabled={
                      disabled ||
                      !fresh ||
                      stale ||
                      (busy && !retryingSend) ||
                      (readOnly && !retryingSend) ||
                      (profile?.runtime !== "available" && !retryingSend) ||
                      !input.trim()
                    }
                  >
                    {retryingSend ? "Vérifier l’envoi" : "Envoyer le message"}
                  </Button>
                </div>
                {profile && profile.runtime !== "available" && (
                  <p className="agents-notice">
                    Aucune clé utilisable pour ce modèle et ce périmètre : changez de modèle ou liez
                    une clé.
                  </p>
                )}
              </form>
            </>
          ) : (
            <div className="chat-empty">
              <h3>Chargement de la conversation…</h3>
            </div>
          )}
          {(failure || stale) && (
            <p className="agents-notice" role="alert">
              {failure ||
                "L’actualisation de la conversation a échoué. Réessayez avant une nouvelle action."}
            </p>
          )}
        </div>
        {!creating && detail.data && (
          <AgentsChatOutputs
            detail={detail.data}
            post={post}
            disabled={disabled}
            fresh={fresh && !stale && !readOnly}
          />
        )}
      </div>
    </section>
  );
}
