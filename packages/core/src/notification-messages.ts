import type { IncidentView, NotificationLevel } from "@godseye/contracts";

export type NotificationMessageType =
  | "incident_opened"
  | "incident_resolved"
  | "rotation_failure"
  | "arrival_test"
  | "notice";
export interface NotificationField {
  name: string;
  value: string;
}
/**
 * The adapter-neutral message every channel kind renders. Human text (`title`, `body`, `fields`)
 * is already redacted: it never contains a URL or a token-like string. `event` is the stable JSON
 * the generic `webhook` adapter sends; other adapters ignore it and format the human text.
 */
export interface NotificationMessage {
  type: NotificationMessageType;
  level: NotificationLevel;
  title: string;
  body: string;
  fields: NotificationField[];
  project: { id: string; name: string } | null;
  at: string;
  event: Record<string, unknown>;
}
export type MessageProject = { id: string; name: string } | null;

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const TOKEN_PATTERN = /[A-Za-z0-9_-]{32,}/g;
/** Strips what must never reach an external service: links and long token-like strings. */
export function redact(text: string): string {
  return text.replace(URL_PATTERN, "[lien retiré]").replace(TOKEN_PATTERN, "[valeur masquée]");
}

const KIND_TITLES: Record<IncidentView["kind"], string> = {
  "archive-lag": "Archive de sauvegarde en retard",
  headroom: "Espace d’archive insuffisant",
  "rotation-failure": "Échec de rotation de secret",
  health: "Santé dégradée",
  provider: "Fournisseur indisponible",
  accounting: "Écart de comptabilité d’usage",
  budget: "Budget dépassé",
  "external-uptime": "Service externe injoignable",
};
const SEVERITY_LEVEL: Record<IncidentView["severity"], NotificationLevel> = {
  warning: "warning",
  critical: "critical",
};

function build(
  partial: Pick<NotificationMessage, "type" | "level" | "title" | "body" | "project" | "at"> & {
    fields?: NotificationField[];
    event: Record<string, unknown>;
  },
): NotificationMessage {
  return {
    ...partial,
    title: redact(partial.title).slice(0, 200),
    body: redact(partial.body),
    fields: (partial.fields ?? []).map((field) => ({
      name: redact(field.name),
      value: redact(field.value),
    })),
  };
}
/**
 * Owner-facing wording of the findings whose summary is a fixed English sentence. Dynamic summaries
 * (carrying measured numbers) and unknown reasons fall back to the recorded summary. The severity is
 * already carried by the adapter's level, so it is not repeated as a field.
 */
const REASON_TEXT: Record<string, string> = {
  BACKUP_STATUS_UNKNOWN:
    "Aucun suivi de sauvegarde n’existe ; la restauration possible est inconnue.",
  ARCHIVE_STATUS_UNKNOWN:
    "L’état de l’archive ne peut pas être vérifié ; la restauration possible est inconnue.",
  ARCHIVE_CHECK_FAILED_OR_OVERDUE:
    "La vérification de l’archive continue a échoué ou est en retard.",
  FULL_BACKUP_OVERDUE: "La sauvegarde complète hebdomadaire est en retard.",
  DIFFERENTIAL_BACKUP_OVERDUE: "La sauvegarde différentielle quotidienne est en retard.",
};
function incidentText(incident: IncidentView): string {
  return REASON_TEXT[incident.reason] ?? incident.summary;
}
function incidentFields(incident: IncidentView): NotificationField[] {
  return [
    { name: "Cause", value: incident.reason },
    ...(incident.subject ? [{ name: "Objet", value: incident.subject }] : []),
    { name: "Occurrences", value: String(incident.occurrences) },
  ];
}

/** An incident was raised. A rotation failure gets its own type so adapters can phrase it specifically. */
export function incidentOpenedMessage(
  incident: IncidentView,
  project: MessageProject,
): NotificationMessage {
  const rotation = incident.kind === "rotation-failure";
  return build({
    type: rotation ? "rotation_failure" : "incident_opened",
    level: SEVERITY_LEVEL[incident.severity],
    title: KIND_TITLES[incident.kind],
    body: incidentText(incident),
    fields: incidentFields(incident),
    project,
    at: incident.lastRaisedAt,
    // The pre-adapter wire shape, unchanged so existing receivers keep working.
    event: {
      type: "incident",
      id: incident.id,
      kind: incident.kind,
      severity: incident.severity,
      state: incident.state,
      subject: incident.subject,
      projectId: incident.projectId,
      environmentId: incident.environmentId,
      reason: incident.reason,
      summary: incident.summary,
      occurrences: incident.occurrences,
      raisedAt: incident.lastRaisedAt,
    },
  });
}
export function incidentResolvedMessage(
  incident: IncidentView,
  project: MessageProject,
): NotificationMessage {
  const how = incident.resolution === "manual" ? "clôturé par le propriétaire" : "résolu";
  return build({
    type: "incident_resolved",
    level: "success",
    title: `Résolu : ${KIND_TITLES[incident.kind]}`,
    body: `L’incident est ${how}. ${incidentText(incident)}`,
    fields: [
      { name: "Cause", value: incident.reason },
      ...(incident.subject ? [{ name: "Objet", value: incident.subject }] : []),
    ],
    project,
    at: incident.resolvedAt ?? incident.lastRaisedAt,
    event: {
      type: "incident_resolved",
      id: incident.id,
      kind: incident.kind,
      severity: incident.severity,
      state: incident.state,
      resolution: incident.resolution,
      subject: incident.subject,
      projectId: incident.projectId,
      environmentId: incident.environmentId,
      reason: incident.reason,
      summary: incident.summary,
      resolvedAt: incident.resolvedAt,
    },
  });
}
export function arrivalTestMessage(
  channel: { id: string; label: string },
  project: MessageProject,
  at: string,
): NotificationMessage {
  return build({
    type: "arrival_test",
    level: "info",
    title: "Test d’arrivée",
    body: `Message de test du contrôleur G.O.D.S.E.Y.E pour le canal « ${channel.label} ». Aucun incident n’est en cause.`,
    project,
    at,
    event: {
      type: "arrival_test",
      channelId: channel.id,
      sentAt: at,
      note: "Test message from the G.O.D.S.E.Y.E controller. No incident is involved.",
    },
  });
}
/** A free-form status or log line a feature wants to post to a (per-project) channel. */
export function noticeMessage(
  project: MessageProject,
  level: NotificationLevel,
  title: string,
  body: string,
  at: string,
): NotificationMessage {
  return build({
    type: "notice",
    level,
    title,
    body,
    project,
    at,
    event: {
      type: "notice",
      level,
      title: redact(title).slice(0, 200),
      body: redact(body),
      projectId: project?.id ?? null,
      sentAt: at,
    },
  });
}
