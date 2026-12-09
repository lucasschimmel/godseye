import type { JobsOverviewView, ProjectDTO } from "@godseye/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { api, resource } from "@/lib/api";
import { Disclosure, Note, Section } from "./ds/layout";
import { JobsDefinitions } from "./jobs-definitions";
import { JobsHistory } from "./jobs-history";
import { JobsOutbox } from "./jobs-outbox";
import { JobsRegisterForm } from "./jobs-register-form";
import { JobsRuns } from "./jobs-runs";
import { Failure, Loading } from "./shared";
import { Button } from "./ui/button";

const engineTitles = {
  unconfigured: "Moteur non configuré, aucune exécution",
  local_fixture: "Moteur de simulation : exécutions simulées",
  local_inngest: "Inngest configuré par cellule",
  local_native: "Moteur natif configuré par cellule",
  unavailable: "Moteur indisponible, aucune exécution",
} as const;
const engineNotes = {
  unconfigured:
    "Les définitions peuvent être enregistrées, mais aucun job n’est planifié ni exécuté.",
  local_fixture:
    "Les exécutions sont simulées pour valider le parcours ; elles ne prouvent aucun effet réel.",
  local_inngest:
    "Foundation garde l’autorité d’exécution. Cette configuration ne prouve pas que chaque moteur répond.",
  local_native:
    "Foundation planifie les crons et admet les événements directement, sans serveur de workflow externe. Cette configuration ne prouve pas que chaque cellule répond.",
  unavailable:
    "Le moteur ne répond pas. Les exécutions en cours restent incertaines jusqu’à réconciliation.",
} as const;

export function JobsPanel() {
  const overview = useQuery({
    ...resource<JobsOverviewView>("jobs", "/jobs"),
    refetchInterval: 5000,
  });
  const projects = useQuery(resource<ProjectDTO[]>("projects", "/projects"));
  const cache = useQueryClient();
  const mutation = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) =>
      api(path, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "idempotency-key": crypto.randomUUID() },
      }),
    onSuccess: () => cache.invalidateQueries(),
  });
  if (!overview.data && overview.isPending) return <Loading />;
  if (!overview.data)
    return (
      <Failure
        error={overview.error ?? new Error("Les jobs sont indisponibles.")}
        retry={() => void overview.refetch()}
      />
    );
  if (projects.isPending) return <Loading />;
  if (projects.isError)
    return <Failure error={projects.error} retry={() => void projects.refetch()} />;
  const data = overview.data;
  const disabled = mutation.isPending;
  // Every job command is enforced server-side; a STEP_UP_REQUIRED refusal opens the shell's
  // passkey sheet and replays the command (router.tsx).
  const post = (path: string, body: unknown) => mutation.mutate({ path, body });
  const held = data.engine.heldEnvironmentIds.map((id) => {
    for (const project of projects.data) {
      const environment = project.environments.find((row) => row.id === id);
      if (environment) return `${project.name} · ${environment.name}`;
    }
    return "Environnement inconnu";
  });
  return (
    <div className="stack">
      <Section
        label="Moteur de jobs"
        title={engineTitles[data.engine.state]}
        description={engineNotes[data.engine.state]}
        actions={
          <Button
            variant="outline"
            disabled={overview.isFetching}
            onClick={() => void overview.refetch()}
          >
            <RefreshCw size={15} />
            Actualiser les jobs
          </Button>
        }
      >
        {data.engine.reason && <p className="mono">Raison : {data.engine.reason}</p>}
        {held.length > 0 ? (
          <p role="status">Environnements suspendus, aucun job n’y démarre : {held.join(", ")}.</p>
        ) : (
          <Note>Aucun environnement suspendu.</Note>
        )}
      </Section>
      {overview.isError && (
        <div className="error-message" role="alert">
          <span>
            Données possiblement périmées : la dernière actualisation a échoué. Les actions reposent
            sur des révisions connues et peuvent être refusées.
          </span>
        </div>
      )}
      {mutation.isError && <Failure error={mutation.error} />}
      {mutation.isSuccess && (
        <p className="success-message" role="status">
          Demande enregistrée. Vérifiez l’état exact ci-dessous.
        </p>
      )}
      <JobsDefinitions overview={data} projects={projects.data} disabled={disabled} post={post} />
      <Disclosure
        label="Enregistrer une nouvelle définition"
        defaultOpen={data.definitions.length === 0}
      >
        <JobsRegisterForm
          projects={projects.data}
          heldEnvironmentIds={data.engine.heldEnvironmentIds}
          disabled={disabled}
          submit={(body) => void post("/jobs/definitions", body)}
        />
      </Disclosure>
      <JobsRuns runs={data.runs} definitions={data.definitions} disabled={disabled} post={post} />
      <JobsHistory runs={data.runs} definitions={data.definitions} />
      <JobsOutbox outbox={data.outbox} disabled={disabled} post={post} />
    </div>
  );
}
