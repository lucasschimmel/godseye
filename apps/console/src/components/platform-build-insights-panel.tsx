import type {
  PlatformBuildInsightsView,
  PlatformJobTrendView,
  PlatformTestRankingView,
} from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { ChartColumn } from "lucide-react";
import { useState } from "react";
import { Failure, Loading, SectionTitle } from "@/components/shared";
import { resource, timestamp } from "@/lib/api";
import {
  formatDuration,
  platformJobLabels,
  platformNotConnectedLabel,
} from "@/lib/platform-builds";
import {
  durationBars,
  formatOptionalDuration,
  formatRate,
  type TrendTone,
  trendLabel,
} from "@/lib/platform-insights";

const CHART_WIDTH = 560;
const CHART_HEIGHT = 96;
const LEGEND: { tone: TrendTone; label: string }[] = [
  { tone: "ok", label: "Réussi" },
  { tone: "danger", label: "Échec" },
  { tone: "attention", label: "Instable" },
  { tone: "neutral", label: "Interrompu" },
];

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="insight-stat">
      <span className="insight-stat-label">{label}</span>
      <strong className="insight-stat-value">{value}</strong>
      <span className="insight-stat-hint">{hint}</span>
    </div>
  );
}

/** Duration of each recorded build, colored by its result; hover or focus names the build. */
function DurationChart({ job }: { job: PlatformJobTrendView }) {
  const [active, setActive] = useState<number | null>(null);
  const { bars, maxMs } = durationBars(job.builds, CHART_WIDTH, CHART_HEIGHT);
  const label = platformJobLabels[job.name] ?? job.name;
  const focused = bars.find((bar) => bar.number === active);
  return (
    <figure className="insight-chart">
      <figcaption>Durée des {bars.length} derniers builds enregistrés</figcaption>
      <svg
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        role="img"
        aria-label={`Durée des derniers builds de ${label}, maximum ${formatDuration(maxMs)}`}
        onMouseLeave={() => setActive(null)}
      >
        <line
          className="insight-baseline"
          x1={0}
          x2={CHART_WIDTH}
          y1={CHART_HEIGHT}
          y2={CHART_HEIGHT}
        />
        {bars.map((bar) => (
          // biome-ignore lint/a11y/noStaticElementInteractions: hover only mirrors the table below
          <g
            key={bar.number}
            className={`insight-bar tone-${bar.tone}${bar.number === active ? " active" : ""}`}
            onMouseEnter={() => setActive(bar.number)}
          >
            {/* Full-height hit target, larger than the mark. */}
            <rect
              className="insight-hit"
              x={bar.x - 1}
              y={0}
              width={bar.width + 2}
              height={CHART_HEIGHT}
            />
            <rect x={bar.x} y={bar.y} width={bar.width} height={bar.height} rx={2} />
            <title>{bar.label}</title>
          </g>
        ))}
      </svg>
      <p className="insight-readout" aria-live="polite">
        {focused
          ? focused.label
          : `Plus long : ${formatDuration(maxMs)} · pointez une barre pour la détailler`}
      </p>
      <ul className="insight-legend">
        {LEGEND.map((item) => (
          <li key={item.tone}>
            <i className={`tone-${item.tone}`} /> {item.label}
          </li>
        ))}
      </ul>
      {/* A table ignores the 1px width of sr-only and would widen the page: wrap it instead. */}
      <div className="sr-only">
        <table>
          <caption>Builds enregistrés de {label}</caption>
          <thead>
            <tr>
              <th scope="col">Build</th>
              <th scope="col">Résultat</th>
              <th scope="col">Durée</th>
              <th scope="col">Étape en échec</th>
            </tr>
          </thead>
          <tbody>
            {job.builds.map((build) => (
              <tr key={build.number}>
                <th scope="row">#{build.number}</th>
                <td>{trendLabel[build.result]}</td>
                <td>{formatDuration(build.durationMs)}</td>
                <td>{build.failedStage ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

function JobTrend({ job }: { job: PlatformJobTrendView }) {
  const label = platformJobLabels[job.name] ?? job.name;
  return (
    <div className="platform-job" data-testid={`insight-job-${job.name}`}>
      <h3>
        {label} <span className="muted mono">{job.name}</span>
      </h3>
      <div className="insight-stats">
        <Stat
          label="Réussite 7 j"
          value={formatRate(job.successRate7d)}
          hint="hors builds interrompus"
        />
        <Stat
          label="Réussite 30 j"
          value={formatRate(job.successRate30d)}
          hint="hors builds interrompus"
        />
        <Stat
          label="Durée médiane"
          value={formatOptionalDuration(job.medianDurationMs)}
          hint="20 derniers builds réussis"
        />
        <Stat
          label="Temps de rétablissement"
          value={formatOptionalDuration(job.meanTimeToRecoveryMs)}
          hint="moyenne, du premier échec au retour au vert (30 j)"
        />
      </div>
      {job.builds.length === 0 ? (
        <p className="panel-caption">Aucun build terminé enregistré pour ce job.</p>
      ) : (
        <DurationChart job={job} />
      )}
    </div>
  );
}

function Ranking({
  title,
  note,
  rows,
}: {
  title: string;
  note: string;
  rows: PlatformTestRankingView[];
}) {
  return (
    <div className="platform-job">
      <h3>{title}</h3>
      <p className="panel-caption">{note}</p>
      {rows.length === 0 ? (
        <p className="panel-caption">Aucun sur les 30 derniers jours.</p>
      ) : (
        <ol className="insight-ranking">
          {rows.map((row) => (
            <li key={row.test} className="insight-ranking-item">
              <span className="mono">{row.test}</span>
              <span className="muted">
                {row.failures} échec{row.failures > 1 ? "s" : ""} · dernier le{" "}
                {timestamp(row.lastFailedAt)}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** Pure rendering of the recorded trends; the caller owns fetching. */
export function PlatformBuildInsightsBody({ data }: { data: PlatformBuildInsightsView }) {
  if (data.state === "not_connected")
    return (
      <p className="quiet-empty" role="status">
        Non raccordé · {platformNotConnectedLabel[data.reason]} Aucune tendance n’est calculée.
      </p>
    );
  return (
    <div className="panel-body">
      <p className="panel-caption">
        {data.recordedSince
          ? `Historique enregistré depuis le ${timestamp(data.recordedSince)} · calculé le ${timestamp(data.computedAt)}`
          : "Aucun build enregistré pour l’instant : l’historique se remplit à chaque build terminé."}
      </p>
      {data.jobs.map((job) => (
        <JobTrend key={job.name} job={job} />
      ))}
      <Ranking
        title="Tests instables"
        note="Tests en échec sur un commit qui a ensuite réussi dans le même job : le code n’a pas changé, le résultat si."
        rows={data.flakyTests}
      />
      <Ranking
        title="Tests le plus souvent en échec"
        note="Nombre de builds où le test a échoué, sur 30 jours."
        rows={data.failingTests}
      />
    </div>
  );
}

/** Trends of the platform builds, from the control plane's own history (Jenkins keeps 30 builds). */
export function PlatformBuildInsightsPanel() {
  const query = useQuery(
    resource<PlatformBuildInsightsView>(
      "platform-build-insights",
      "/infrastructure/jenkins/insights",
    ),
  );
  return (
    <section
      className="panel"
      aria-labelledby="platform-insights-title"
      data-testid="platform-insights"
    >
      <div className="panel-heading">
        <SectionTitle>
          <span id="platform-insights-title">Tendances des builds</span>
        </SectionTitle>
        <ChartColumn size={18} />
      </div>
      <p className="panel-note">
        Calculé à partir de l’historique que G.O.D.S.E.Y.E enregistre à chaque build terminé :
        Jenkins ne garde que les 30 derniers. Les builds interrompus ne comptent ni comme réussite
        ni comme échec.
      </p>
      {query.isPending ? (
        <Loading />
      ) : query.isError || !query.data ? (
        <Failure
          error={query.error ?? new Error("Tendances indisponibles.")}
          retry={() => void query.refetch()}
        />
      ) : (
        <PlatformBuildInsightsBody data={query.data} />
      )}
    </section>
  );
}
