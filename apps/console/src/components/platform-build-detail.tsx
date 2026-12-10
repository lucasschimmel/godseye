import type { PlatformBuildDetailView, PlatformBuildTriggerView } from "@godseye/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Play } from "lucide-react";
import { useState } from "react";
import { Failure, Loading } from "@/components/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { formatDuration, platformUnavailableLabel } from "@/lib/platform-builds";
import { keyedStages, stageLabel, stageTone, testsSummary } from "@/lib/platform-insights";

const STAGES_MISSING =
  "Étapes indisponibles : le plugin Jenkins « pipeline-rest-api » n’est pas installé.";

/** Pure rendering of one build's stages and failed tests. */
export function BuildDetailBody({ data }: { data: PlatformBuildDetailView }) {
  const { stages, tests } = data;
  return (
    <div className="build-detail" data-testid={`build-detail-${data.job}-${data.number}`}>
      <h4>Étapes</h4>
      {stages.state === "unavailable" ? (
        <p className="panel-caption" role="status">
          {stages.reason === "NOT_FOUND"
            ? STAGES_MISSING
            : `Étapes indisponibles · ${platformUnavailableLabel[stages.reason]}`}
        </p>
      ) : stages.stages.length === 0 ? (
        <p className="panel-caption">Aucune étape enregistrée.</p>
      ) : (
        <ol className="build-stages">
          {keyedStages(stages.stages).map(({ key, stage }) => (
            <li key={key} className={`build-stage tone-${stageTone(stage.status)}`}>
              <span className="build-stage-name">{stage.name}</span>
              <span className="build-stage-meta">
                {stageLabel[stage.status]}
                {stage.status === "NOT_EXECUTED" ? "" : ` · ${formatDuration(stage.durationMs)}`}
              </span>
            </li>
          ))}
        </ol>
      )}
      <h4>Tests</h4>
      <p className="panel-caption">
        {tests.state === "unavailable"
          ? `Résultats des tests indisponibles · ${platformUnavailableLabel[tests.reason]}`
          : testsSummary(tests)}
      </p>
      {tests.state === "observed" && tests.failures.length > 0 ? (
        <ul className="build-failures">
          {tests.failures.map((failure) => (
            <li key={`${failure.className}\n${failure.name}`}>
              <span className="mono">
                {failure.className ? `${failure.className} › ` : ""}
                {failure.name}
              </span>
              {failure.message ? <pre>{failure.message}</pre> : null}
            </li>
          ))}
          {tests.failed > tests.failures.length ? (
            <li className="muted">
              … et {tests.failed - tests.failures.length} autre(s), voir le rapport Jenkins.
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}

/** Stages and failed tests of one build, loaded when the owner expands its row. */
export function BuildDetail({ job, number }: { job: string; number: number }) {
  const query = useQuery({
    queryKey: ["platform-build-detail", job, number],
    queryFn: () =>
      api<PlatformBuildDetailView>(
        `/infrastructure/jenkins/jobs/${encodeURIComponent(job)}/builds/${number}`,
      ),
    retry: 1,
    // A finished build never changes; a running one is re-read when the row is reopened.
    staleTime: 60_000,
  });
  if (query.isPending) return <Loading />;
  if (query.isError || !query.data)
    return (
      <Failure
        error={query.error ?? new Error("Détail indisponible.")}
        retry={() => void query.refetch()}
      />
    );
  return <BuildDetailBody data={query.data} />;
}

/**
 * Starts a platform job. The server requires a recent passkey (the shell's sheet replays the
 * request once confirmed), refuses unknown branches and audits every start.
 */
export function TriggerBuild({ job, takesBranch }: { job: string; takesBranch: boolean }) {
  const cache = useQueryClient();
  const [branch, setBranch] = useState("develop");
  const [open, setOpen] = useState(false);
  const mutation = useMutation({
    mutationFn: () =>
      api<PlatformBuildTriggerView>(
        `/infrastructure/jenkins/jobs/${encodeURIComponent(job)}/builds`,
        {
          method: "POST",
          body: JSON.stringify(takesBranch ? { branch: branch.trim() } : {}),
          headers: { "idempotency-key": crypto.randomUUID() },
        },
      ),
    onSuccess: () => {
      setOpen(false);
      void cache.invalidateQueries({ queryKey: ["platform-builds"] });
    },
  });
  if (!open)
    return (
      <div className="build-trigger">
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
          <Play /> Lancer un build
        </Button>
        {mutation.data ? (
          <Badge variant="outline" className="state state-running" role="status">
            Demandé{mutation.data.branch ? ` sur ${mutation.data.branch}` : ""} · en file d’attente
          </Badge>
        ) : null}
      </div>
    );
  return (
    <form
      className="build-trigger"
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      {takesBranch ? (
        <label htmlFor={`trigger-branch-${job}`}>
          Branche
          <Input
            id={`trigger-branch-${job}`}
            maxLength={200}
            pattern="[A-Za-z0-9._/\-]+"
            required
            value={branch}
            onChange={(event) => setBranch(event.target.value)}
          />
        </label>
      ) : (
        <span className="panel-caption">Rejoue la vérification de main.</span>
      )}
      <Button type="submit" size="sm" disabled={mutation.isPending}>
        Confirmer le lancement
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
        Annuler
      </Button>
      {mutation.isError ? (
        <span className="panel-caption" role="alert">
          {mutation.error.message}
        </span>
      ) : null}
    </form>
  );
}
