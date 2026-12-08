import type {
  ObservabilityHealthView,
  ObservabilityTimelineView,
  ProjectDTO,
  TelemetryPageView,
} from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { resource, timestamp } from "@/lib/api";
import { AGENT_REFRESH_MS } from "./agents-labels";
import { Note, Row, Rows, Section } from "./ds/layout";
import { StatusPill, type Tone } from "./ds/viz";
import { IncidentsPanel } from "./incidents-panel";
import { Failure, Loading } from "./shared";
import { TelemetryFilters } from "./telemetry-filters";
import { queryString } from "./telemetry-shared";
import { Button } from "./ui/button";

const freshness: Record<string, { label: string; tone: Tone }> = {
  fresh: { label: "Récente", tone: "ok" },
  stale: { label: "Périmée", tone: "warn" },
  missing: { label: "Manquante", tone: "danger" },
  unavailable: { label: "Indisponible", tone: "unk" },
  unknown: { label: "Inconnue", tone: "unk" },
};
const UNKNOWN_FRESHNESS = { label: "Inconnue", tone: "unk" } as const;

export function ProjectTimeline({
  projectId,
  environmentId,
}: {
  projectId?: string;
  environmentId?: string;
}) {
  const query = queryString({ projectId: projectId ?? "", environmentId: environmentId ?? "" });
  const timeline = useQuery(
    resource<ObservabilityTimelineView>(`timeline:${query}`, `/observability/timeline?${query}`),
  );
  return (
    <section className="card" aria-labelledby="timeline-title">
      <div className="card-head">
        <h2 id="timeline-title">Chronologie corrélée</h2>
        <span className="legend">seules les identités explicites corrèlent</span>
      </div>
      {timeline.isError ? (
        <Failure error={timeline.error} retry={() => void timeline.refetch()} />
      ) : !timeline.data ? (
        <Loading />
      ) : (
        <>
          {!timeline.data.entries.length && (
            <p className="faint">Aucune entrée dans ce périmètre.</p>
          )}
          <ol className="timeline-rows">
            {timeline.data.entries.slice(0, 20).map((entry) => (
              <li key={`${entry.kind}:${entry.id}`}>
                <time className="mono faint" dateTime={entry.occurredAt}>
                  {timestamp(entry.occurredAt)}
                </time>
                <span className="tag mono">{entry.kind}</span>
                <span>{entry.state}</span>
                <span className="mono faint" title={entry.id}>
                  {entry.correlation
                    ? `${entry.correlation.kind} ${entry.correlation.id.slice(0, 8)}`
                    : "sans corrélation"}
                </span>
              </li>
            ))}
          </ol>
          {(timeline.data.truncated || timeline.data.entries.length > 20) && (
            <p className="faint small">Chronologie tronquée aux entrées les plus récentes.</p>
          )}
        </>
      )}
    </section>
  );
}

function TelemetryFeed({
  kind,
  filters,
}: {
  kind: "logs" | "metrics";
  filters: Record<string, string>;
}) {
  const [cursor, setCursor] = useState("");
  const query = queryString({ ...filters, cursor });
  const result = useQuery(
    resource<TelemetryPageView>(`telemetry:${kind}:${query}`, `/observability/${kind}?${query}`),
  );
  return (
    <Section
      title={kind === "logs" ? "Événements structurés" : "Mesures locales du contrôleur"}
      count={result.data?.records.length}
      description={
        kind === "logs"
          ? "Événements fixes expurgés : ni stdout brut ni contenu de requête."
          : "Échantillons réels du processus : CPU en microsecondes cumulées, mémoire en octets."
      }
      actions={
        <Button variant="ghost" size="sm" onClick={() => void result.refetch()}>
          Actualiser les échantillons
        </Button>
      }
    >
      {result.isError ? (
        <Failure error={result.error} retry={() => void result.refetch()} />
      ) : !result.data ? (
        <Loading />
      ) : (
        <>
          {result.data.gap && (
            <p role="alert" className="ds-note">
              Lacune de rétention ou de curseur : cette page ne prouve pas un historique continu.
            </p>
          )}
          <Note>
            Rétention : {result.data.retentionDays} jours · continuité des sources inconnue.
          </Note>
          {!result.data.records.length ? (
            <p className="ds-empty-line">Aucun échantillon conservé pour ce périmètre.</p>
          ) : (
            <div className="telemetry-records">
              {result.data.records.map((r) => (
                <details className="telemetry-record" key={r.id}>
                  <summary>
                    <time className="mono faint" dateTime={r.observedAt}>
                      {timestamp(r.observedAt)}
                    </time>
                    <span>{r.event}</span>
                    <span className="tag mono">{r.code}</span>
                    <span className="faint">{r.state}</span>
                  </summary>
                  <p>
                    Source {r.sourceId} · curseur {r.cursor} · reçu {timestamp(r.receivedAt)}
                  </p>
                  <p>
                    Niveau {r.level} · projet {r.scope.projectId ?? "Global"} · environnement{" "}
                    {r.scope.environmentId ?? "—"}
                  </p>
                  <p>
                    Corrélation :{" "}
                    {r.correlation ? `${r.correlation.kind} / ${r.correlation.id}` : "Aucune"}
                  </p>
                  {r.metrics.map((m) => (
                    <p className="mono" key={m.name}>
                      {m.name} : {m.value}
                    </p>
                  ))}
                </details>
              ))}
            </div>
          )}
          <div className="inline-actions">
            <Button variant="outline" size="sm" disabled={!cursor} onClick={() => setCursor("")}>
              Première page
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!result.data.records.length || String(result.data.nextCursor) === cursor}
              onClick={() => setCursor(String(result.data.nextCursor))}
            >
              Échantillons suivants
            </Button>
          </div>
        </>
      )}
    </Section>
  );
}

function SourceHealth({ health }: { health: ObservabilityHealthView }) {
  if (!health.sources.length)
    return (
      <p className="ds-empty-line">
        Aucune source enregistrée. L’absence d’observation ne prouve pas un état sain.
      </p>
    );
  return (
    <>
      <Rows label="Sources d’observation">
        {health.sources.map((h) => {
          const state = freshness[h.freshness] ?? UNKNOWN_FRESHNESS;
          return (
            <Row
              key={h.source.id}
              title={h.source.name}
              aside={<StatusPill tone={state.tone}>{state.label}</StatusPill>}
              meta={
                <>
                  Souhaité {h.desiredState} · observé {h.observedState ?? "inconnu"} · vu{" "}
                  {h.observedAt ? timestamp(h.observedAt) : "jamais"} · reçu{" "}
                  {h.receivedAt ? timestamp(h.receivedAt) : "jamais"} · seuil{" "}
                  {h.source.staleAfterSeconds} s
                  <br />
                  <span className="mono">
                    {h.source.kind} · projet {h.source.scope.projectId ?? "global"} · environnement{" "}
                    {h.source.scope.environmentId ?? "—"}
                  </span>
                </>
              }
            />
          );
        })}
      </Rows>
      {health.truncated && <Note>Liste des sources tronquée.</Note>}
    </>
  );
}

export function ObservabilityPanel() {
  const [filters, setFilters] = useState<Record<string, string>>({});
  const query = queryString(filters);
  const health = useQuery({
    ...resource<ObservabilityHealthView>(`health:${query}`, `/observability/health?${query}`),
    refetchInterval: AGENT_REFRESH_MS,
  });
  const projects = useQuery(resource<ProjectDTO[]>("projects", "/projects"));
  const observer = health.data?.externalObserver === "configured" ? "configuré" : "non configuré";
  return (
    <div className="telemetry-stack">
      <Section title="Périmètre des observations">
        {projects.data ? (
          <TelemetryFilters projects={projects.data} values={filters} change={setFilters} />
        ) : projects.isError ? (
          <Failure error={projects.error} />
        ) : (
          <Loading />
        )}
      </Section>
      <Section
        title="Sources et fraîcheur"
        count={health.data?.sources.length}
        description={
          health.data
            ? `Métriques d’hôte distant indisponibles. Observateur externe ${observer} : un hôte arrêté ne peut pas constater sa propre perte.`
            : undefined
        }
        actions={
          <Button variant="ghost" size="sm" onClick={() => void health.refetch()}>
            Actualiser les sources
          </Button>
        }
      >
        {health.isError ? (
          <Failure error={health.error} retry={() => void health.refetch()} />
        ) : !health.data ? (
          <Loading />
        ) : (
          <SourceHealth health={health.data} />
        )}
      </Section>
      <div className="two">
        <TelemetryFeed key={`logs:${query}`} kind="logs" filters={filters} />
        <TelemetryFeed key={`metrics:${query}`} kind="metrics" filters={filters} />
      </div>
      <ProjectTimeline projectId={filters.projectId} environmentId={filters.environmentId} />
      <div id="incidents">{projects.data && <IncidentsPanel projects={projects.data} />}</div>
    </div>
  );
}
