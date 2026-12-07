import type {
  NotificationAttemptView,
  NotificationChannelKind,
  NotificationChannelOverviewView,
  NotificationChannelView,
  ProjectDTO,
} from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { resource } from "@/lib/api";
import { attemptBrief, attemptText } from "@/lib/notification-attempts";
import { BINDING_EXPLANATION, channelSummary, KIND_INFO } from "@/lib/notification-kinds";
import { Disclosure, Field, FieldGrid, FormActions, Note, Row, Rows, Section } from "./ds/layout";
import { EmptyState, Failure, Loading } from "./shared";
import { useTelemetryMutation } from "./telemetry-shared";
import { Button } from "./ui/button";

const BASE = "/notifications/channels";
const EMPTY_FORM = {
  kind: "webhook" as NotificationChannelKind,
  label: "",
  url: "",
  signingSecret: "",
  projectId: "",
};

function AttemptPill({ name, attempt }: { name: string; attempt: NotificationAttemptView }) {
  const { tone, text } = attemptBrief(attempt);
  return (
    <span className={`pill-status ${tone}`}>
      <span className={`dot ${tone}`} aria-hidden="true" />
      {name} · {text}
    </span>
  );
}

/** Failed and unknown sends keep their full explanation; confirmed ones fit in the pill. */
function AttemptDetails({ channel }: { channel: NotificationChannelView }) {
  const details = [
    { attempt: channel.test, subject: "test" as const },
    { attempt: channel.delivery, subject: "message" as const },
  ].filter(({ attempt }) => attempt.state === "failed" || attempt.state === "unknown");
  if (details.length === 0) return null;
  return (
    <>
      {details.map(({ attempt, subject }) => (
        <p key={subject} className="ds-note">
          {attemptText(attempt, subject)}
        </p>
      ))}
    </>
  );
}

/** Owner notification channels (webhook, Discord): add, send a real arrival test, remove. The URL and secret are write-only. */
export function NotificationChannelsPanel() {
  const channels = useQuery(
    resource<NotificationChannelOverviewView>("notification-channels", BASE),
  );
  const projects = useQuery(resource<ProjectDTO[]>("projects", "/projects"));
  // A refused write (stale passkey) opens the shell's confirmation sheet, then retries once.
  const mutation = useTelemetryMutation();
  const [form, setForm] = useState(EMPTY_FORM);
  const [tested, setTested] = useState<NotificationChannelView | null>(null);
  if (channels.isPending) return <Loading />;
  if (channels.isError)
    return <Failure error={channels.error} retry={() => void channels.refetch()} />;
  const overview = channels.data;
  const usable = overview.adapter === "available";
  const full = overview.channels.length >= overview.limit;
  const canWrite = usable && !mutation.isPending;
  const info = KIND_INFO[form.kind];
  async function add() {
    await mutation.post(BASE, {
      kind: form.kind,
      label: form.label,
      url: form.url,
      ...(info.signable && form.signingSecret ? { signingSecret: form.signingSecret } : {}),
      ...(form.projectId ? { projectId: form.projectId } : {}),
    });
    setForm(EMPTY_FORM);
  }
  async function test(channel: NotificationChannelView) {
    const result = await mutation.post(`${BASE}/${channel.id}/test`, {
      expectedRevision: channel.revision,
    });
    setTested(result as NotificationChannelView);
  }
  return (
    <div className="section-gap">
      <Section
        label="Canaux de notification"
        title="Canaux de notification"
        description="Incidents ouverts ou résolus, échecs de rotation et messages de test partent vers ces destinations."
        actions={
          <span className="faint small mono">
            {overview.channels.length} / {overview.limit}
          </span>
        }
      >
        {!usable && (
          <p className="callout danger" role="status">
            Cet adaptateur ne peut pas stocker de canal : aucune matière de chiffrement n’est
            disponible sur ce contrôleur. Rien ne sera envoyé.
          </p>
        )}
        {mutation.isError && <Failure error={mutation.error ?? new Error("L’action a échoué.")} />}
        {tested && (
          <p
            role="status"
            className={tested.test.state === "confirmed" ? "success-message" : "ds-note"}
          >
            {tested.test.state === "confirmed"
              ? `Test confirmé : « ${tested.label} » a répondu HTTP ${tested.test.httpStatus ?? "2xx"}.`
              : tested.test.state === "unknown"
                ? `Résultat inconnu pour « ${tested.label} » : le message a peut-être été publié, rien n’est confirmé.`
                : `Test en échec pour « ${tested.label} » : rien n’a été confirmé.`}
          </p>
        )}
        {overview.channels.length === 0 ? (
          <EmptyState
            title="Aucun canal de notification"
            description="Aucun message externe n’est envoyé tant qu’aucun canal n’est ajouté."
          />
        ) : (
          <Rows label="Canaux">
            {overview.channels.map((channel) => (
              <Row
                key={channel.id}
                title={channel.label}
                meta={channelSummary(channel)}
                aside={
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!canWrite}
                      onClick={() => void test(channel).catch(() => undefined)}
                    >
                      Envoyer un test d’arrivée
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={!canWrite}
                      onClick={() =>
                        mutation.mutate({
                          method: "POST",
                          path: `${BASE}/${channel.id}/remove`,
                          body: { expectedRevision: channel.revision },
                        })
                      }
                    >
                      Retirer
                    </Button>
                  </>
                }
              >
                <div className="inline-actions">
                  <AttemptPill name="Test" attempt={channel.test} />
                  <AttemptPill name="Dernier message" attempt={channel.delivery} />
                </div>
                <AttemptDetails channel={channel} />
              </Row>
            ))}
          </Rows>
        )}
      </Section>
      {overview.channels.length > 0 && (
        <Note>
          « Confirmé » veut dire que le récepteur a répondu 2xx : cela prouve la réception par ce
          service, pas qu’une personne a lu le message.
        </Note>
      )}
      <Note>L’adresse et le secret de signature ne sont jamais réaffichés ni journalisés.</Note>
      {usable && (
        <Disclosure label="Ajouter un canal" defaultOpen={overview.channels.length === 0}>
          <form
            className="ds-form"
            aria-label="Ajouter un canal de notification"
            onSubmit={(event) => {
              event.preventDefault();
              if (canWrite && !full) void add().catch(() => undefined);
            }}
          >
            <fieldset className="ds-choices">
              <legend>Type de canal</legend>
              {(Object.keys(KIND_INFO) as NotificationChannelKind[]).map((kind) => (
                <label key={kind} className="ds-choice">
                  <input
                    type="radio"
                    name="notification-kind"
                    checked={form.kind === kind}
                    onChange={() => setForm({ ...form, kind, signingSecret: "" })}
                  />
                  <strong>{KIND_INFO[kind].label}</strong>
                  <small>{KIND_INFO[kind].summary}</small>
                </label>
              ))}
            </fieldset>
            <Note>{info.explanation}</Note>
            <FieldGrid pairs>
              <Field id="channel-label" label="Nom du canal">
                <input
                  id="channel-label"
                  required
                  maxLength={60}
                  placeholder="Alertes production"
                  value={form.label}
                  onChange={(event) => setForm({ ...form, label: event.target.value })}
                />
              </Field>
              <Field id="channel-project" label="Projet (facultatif)" hint={BINDING_EXPLANATION}>
                <select
                  id="channel-project"
                  value={form.projectId}
                  onChange={(event) => setForm({ ...form, projectId: event.target.value })}
                >
                  <option value="">Tous les projets (canal global)</option>
                  {(projects.data ?? []).map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field id="channel-url" label={info.urlLabel} hint={info.urlHelp} wide>
                <input
                  id="channel-url"
                  required
                  type="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={info.urlPlaceholder}
                  value={form.url}
                  onChange={(event) => setForm({ ...form, url: event.target.value })}
                />
              </Field>
              {info.signable && (
                <Field
                  id="channel-secret"
                  label="Secret de signature (facultatif)"
                  hint="16 caractères minimum. Le récepteur s’en sert pour vérifier la signature HMAC."
                  wide
                >
                  <input
                    id="channel-secret"
                    type="password"
                    autoComplete="new-password"
                    minLength={16}
                    maxLength={200}
                    value={form.signingSecret}
                    onChange={(event) => setForm({ ...form, signingSecret: event.target.value })}
                  />
                </Field>
              )}
            </FieldGrid>
            <FormActions
              note={
                full
                  ? `Limite de ${overview.limit} canaux atteinte.`
                  : "Votre clé d’accès vous sera demandée si la dernière confirmation est trop ancienne."
              }
            >
              <Button type="submit" disabled={!canWrite || full}>
                Ajouter le canal
              </Button>
            </FormActions>
          </form>
        </Disclosure>
      )}
    </div>
  );
}
