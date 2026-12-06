import type { AgentProfileView, ProjectDTO, Watch, WatchRun } from "@godseye/contracts";
import { useState } from "react";
import { timestamp } from "@/lib/api";
import { WATCH_ERROR_LABELS, WATCH_KIND_LABELS, WATCH_RUN_STATE_LABELS } from "@/lib/hermes-labels";
import { budgetUse, formatMicros } from "@/lib/hermes-money";
import { hermesProblem } from "@/lib/hermes-problem";
import { cronLabel, relativeTime } from "@/lib/hermes-schedule";
import { type AgentPost, agentRoleLabels } from "./agents-labels";
import { StatusPill, type Tone } from "./ds/viz";
import { HermesWatchEdit } from "./hermes-watches-edit";
import { Button } from "./ui/button";

const RUN_TONES: Record<WatchRun["state"], Tone> = {
  queued: "warn",
  running: "warn",
  succeeded: "ok",
  failed: "danger",
  skipped: "muted",
  cancelled: "muted",
};

export function HermesWatchCard({
  watch,
  profiles,
  projects,
  post,
  disabled,
  paused,
  openHistory,
}: {
  watch: Watch;
  profiles: AgentProfileView[];
  projects: ProjectDTO[];
  post: AgentPost;
  disabled: boolean;
  paused: boolean;
  openHistory: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [problem, setProblem] = useState("");
  const act = async (path: string, body: unknown) => {
    setProblem("");
    try {
      await post(path, body);
    } catch (error) {
      setProblem(hermesProblem(error));
    }
  };
  const profile = profiles.find((row) => row.id === watch.profileId);
  const project = projects.find((row) => row.id === watch.projectId);
  const running = watch.lastRun?.state === "running" || watch.lastRun?.state === "queued";
  return (
    <article className="hp-card card" aria-label={watch.name}>
      <div className="hp-card-top">
        <h3>{watch.name}</h3>
        <StatusPill tone={watch.enabled ? "ok" : "muted"}>
          {watch.enabled ? "Activée" : "Désactivée"}
        </StatusPill>
      </div>
      <div className="hp-chips">
        {watch.builtin && <span className="tag">Intégrée</span>}
        <span className="chip">
          {watch.executor === "hermes" ? "Agent Hermès" : "Déterministe"}
        </span>
        <span className="chip">{WATCH_KIND_LABELS[watch.kind]}</span>
        {project && <span className="chip scope">{project.name}</span>}
      </div>
      {watch.description && <p className="hp-text dim">{watch.description}</p>}
      <dl className="kv compact hp-kv">
        <div>
          <dt>Calendrier</dt>
          <dd>{cronLabel(watch.schedule)}</dd>
        </div>
        <div>
          <dt>Prochaine</dt>
          <dd>
            {watch.enabled && watch.nextRunAt
              ? `${timestamp(watch.nextRunAt)} (${relativeTime(watch.nextRunAt)})`
              : "Aucune planifiée"}
          </dd>
        </div>
        {watch.executor === "hermes" && (
          <div>
            <dt>Profil</dt>
            <dd>{profile ? agentRoleLabels[profile.role] : "Aucun profil"}</dd>
          </div>
        )}
      </dl>
      <LastRun run={watch.lastRun} />
      <Spend watch={watch} />
      <div className="hp-actions">
        <Button
          variant="outline"
          disabled={disabled}
          onClick={() =>
            void act(`/watches/${watch.id}`, {
              expectedRevision: watch.revision,
              enabled: !watch.enabled,
            })
          }
        >
          {watch.enabled ? "Désactiver" : "Activer"}
        </Button>
        <Button
          variant="outline"
          disabled={disabled || running || paused}
          title={paused ? "Agents en pause" : undefined}
          onClick={() => void act(`/watches/${watch.id}/run`, { expectedRevision: watch.revision })}
        >
          {running ? "Exécution en cours" : "Lancer maintenant"}
        </Button>
        <Button variant="outline" disabled={disabled} onClick={() => setEditing((v) => !v)}>
          {editing ? "Fermer" : "Modifier"}
        </Button>
        <Button variant="ghost" onClick={openHistory}>
          Historique
        </Button>
      </div>
      {problem && (
        <p className="agents-problem" role="alert">
          {problem}
        </p>
      )}
      {editing && (
        <HermesWatchEdit
          watch={watch}
          profiles={profiles}
          projects={projects}
          post={post}
          disabled={disabled}
          done={() => setEditing(false)}
        />
      )}
    </article>
  );
}

export function RunState({ run }: { run: WatchRun }) {
  return <StatusPill tone={RUN_TONES[run.state]}>{WATCH_RUN_STATE_LABELS[run.state]}</StatusPill>;
}

export function RunDelta({ run }: { run: WatchRun }) {
  if (!run.delta) return null;
  const { added, removed, changed } = run.delta;
  if (!added && !removed && !changed) return <span className="faint small">Aucun changement</span>;
  return (
    <span className="hp-delta mono small">
      +{added} · −{removed} · ~{changed}
    </span>
  );
}

function LastRun({ run }: { run: WatchRun | null }) {
  if (!run) return <p className="faint small">Jamais exécutée.</p>;
  return (
    <div className="hp-run">
      <div className="hp-run-top">
        <RunState run={run} />
        <RunDelta run={run} />
        <time className="faint small" dateTime={run.finishedAt ?? run.queuedAt}>
          {relativeTime(run.finishedAt ?? run.queuedAt)}
        </time>
      </div>
      {run.error && <p className="agents-problem">{WATCH_ERROR_LABELS[run.error]}</p>}
      {run.summary && <p className="hp-text hp-clamp">{run.summary}</p>}
    </div>
  );
}

function Spend({ watch }: { watch: Watch }) {
  const use = budgetUse(watch.spentMicros30d, watch.budget.monthlyMicros);
  return (
    <div className="hp-spend">
      <div className="hp-spend-text small">
        <span className="dim">Dépense sur 30 jours</span>
        <span className="mono">
          {formatMicros(watch.spentMicros30d)} / {formatMicros(watch.budget.monthlyMicros)}
        </span>
      </div>
      <div className={`hp-bar ${use.tone}`} aria-hidden="true">
        <span style={{ width: `${Math.round(use.ratio * 100)}%` }} />
      </div>
    </div>
  );
}
