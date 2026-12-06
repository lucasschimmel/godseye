import type {
  BackendConfigurationDTO,
  CellProvisionStateInput,
  CellProvisionView,
  ComposedCellTransitionInput,
  DatabaseOverviewView,
  DatabasePreparationView,
  EnvironmentView,
  InfrastructureOverviewView,
  InfrastructurePreparationView,
  ProjectDTO,
  ProvisionCellInput,
} from "@godseye/contracts";
import { ProvisionCell } from "@godseye/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, api, resource, timestamp } from "@/lib/api";
import { environmentLabel, ordinaryEnvironment } from "@/lib/environment-labels";
import { confirmIdentity, MANUAL_STEP_UP, withStepUp } from "@/lib/step-up";
import { Failure, Loading, SectionTitle } from "./shared";
import { Button } from "./ui/button";

const cellPath = "/infrastructure/cell-provisioning";
const statusPollMs = 5000;
const states: Record<CellProvisionStateInput, string> = {
  preparing: "Préparation",
  queued: "En attente",
  waiting: "Allocations en cours",
  interrupted: "Activation interrompue",
  ready: "Cellule prête",
  stopping: "Arrêt en cours",
  stopped: "Cellule arrêtée",
  resuming: "Reprise en cours",
  releasing: "Libération en cours",
  released: "Cellule libérée",
};
const transitions = {
  stop: "Arrêter la cellule",
  resume: "Reprendre la cellule",
  release: "Libérer la cellule",
  abandon: "Abandonner cette admission",
} satisfies Record<ComposedCellTransitionInput["action"], string>;

function postCell(path: string, input: unknown, key: string) {
  return api<CellProvisionView>(path, {
    method: "POST",
    headers: { "idempotency-key": key },
    body: JSON.stringify(input),
  });
}

async function getCell(path: string) {
  try {
    return await api<CellProvisionView>(path);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function ComposedCellPanel({
  infrastructure,
  projects,
}: {
  infrastructure: InfrastructureOverviewView;
  projects: ProjectDTO[];
}) {
  const [selected, setSelected] = useState("");
  const preparation = infrastructure.preparations.find((item) => item.id === selected);
  const project = projects.find((item) => item.id === preparation?.projectId);
  const environment = project?.environments.find((item) => item.id === preparation?.environmentId);
  return (
    <section className="panel" id="cellule-composee">
      <div className="panel-heading">
        <SectionTitle>Cellule composée</SectionTitle>
      </div>
      <div className="infra-form">
        {!infrastructure.preparations.length ? (
          <p>Préparez un environnement Docker et un profil PostgreSQL pour le même projet.</p>
        ) : (
          <label>
            Préparation Docker
            <select value={selected} onChange={(event) => setSelected(event.target.value)}>
              <option value="">Choisir une préparation</option>
              {infrastructure.preparations.map((item) => {
                const owner = projects.find((candidate) => candidate.id === item.projectId);
                const target = owner?.environments.find(
                  (candidate) => candidate.id === item.environmentId,
                );
                return (
                  <option key={item.id} value={item.id}>
                    {owner?.name ?? item.projectId} ·{" "}
                    {target ? environmentLabel(target) : item.environmentId} ·{" "}
                    {timestamp(item.createdAt)} · {item.hash.slice(0, 12)}
                  </option>
                );
              })}
            </select>
          </label>
        )}
        {preparation && project && environment && (
          <CellDetails
            key={preparation.id}
            application={preparation}
            project={project}
            environment={environment}
            infrastructure={infrastructure}
          />
        )}
      </div>
    </section>
  );
}

function CellDetails({
  application,
  project,
  environment,
  infrastructure,
}: {
  application: InfrastructurePreparationView;
  project: ProjectDTO;
  environment: EnvironmentView;
  infrastructure: InfrastructureOverviewView;
}) {
  const cache = useQueryClient();
  const path = `${cellPath}/${application.allocationId}`;
  const statusKey = ["composed-cell", application.allocationId];
  const status = useQuery({
    ...resource<CellProvisionView | null>("composed-cell", path),
    queryKey: statusKey,
    queryFn: () => getCell(path),
    refetchInterval: (query) => (query.state.data?.state === "released" ? false : statusPollMs),
  });
  const transition = useMutation({
    meta: MANUAL_STEP_UP,
    mutationFn: (action: ComposedCellTransitionInput["action"]) => {
      const key = crypto.randomUUID();
      return withStepUp(transitions[action], () => postCell(`${path}/lifecycle`, { action }, key));
    },
    onSuccess: (cell) => {
      cache.setQueryData(statusKey, cell);
      void cache.invalidateQueries();
    },
  });
  if (status.isPending) return <Loading />;
  if (status.isError) return <Failure error={status.error} retry={() => void status.refetch()} />;
  if (!status.data) {
    const current =
      application.inventoryRevision === infrastructure.revision &&
      application.observationRevision === infrastructure.observationRevision;
    const unused = !infrastructure.allocations.some(
      (item) => item.environmentId === environment.id && item.state !== "released",
    );
    return (
      <CellAdmission
        application={application}
        project={project}
        environment={environment}
        disabled={
          !current ||
          !unused ||
          !ordinaryEnvironment(environment) ||
          !infrastructure.executionAvailable
        }
        onAdmitted={(cell) => cache.setQueryData(statusKey, cell)}
      />
    );
  }
  const cell = status.data;
  return (
    <>
      <p role="status">{states[cell.state]}</p>
      {cell.errorCode && <p className="mono">{cell.errorCode}</p>}
      {cell.state === "preparing" && cell.errorCode && (
        <p>
          Pour reprendre une admission sans allocation, actualisez les mesures et préparez à nouveau
          Docker et PostgreSQL pour cet environnement, ou abandonnez-la : rien n’a été alloué.
        </p>
      )}
      {cell.state === "released" && cell.errorCode === "ABANDONED" && (
        <p className="muted">Admission abandonnée sans allocation ; l’environnement est libre.</p>
      )}
      <p className="mono">Allocation PostgreSQL {cell.databaseAllocationId}</p>
      {transition.isError && <Failure error={transition.error} />}
      <div className="infra-actions">
        {cell.state === "preparing" && cell.errorCode && (
          <Button
            variant="outline"
            disabled={transition.isPending}
            onClick={() => transition.mutate("abandon")}
          >
            {transitions.abandon}
          </Button>
        )}
        {cell.state === "ready" && (
          <Button
            variant="outline"
            disabled={transition.isPending}
            onClick={() => transition.mutate("stop")}
          >
            {transitions.stop}
          </Button>
        )}
        {cell.state === "stopped" && (
          <>
            <Button
              variant="outline"
              disabled={transition.isPending}
              onClick={() => transition.mutate("resume")}
            >
              {transitions.resume}
            </Button>
            <Button
              variant="outline"
              disabled={transition.isPending}
              onClick={() => transition.mutate("release")}
            >
              {transitions.release}
            </Button>
          </>
        )}
      </div>
      {cell.state === "stopped" && (
        <p className="muted">La libération conserve la base PostgreSQL suspendue.</p>
      )}
    </>
  );
}

function CellAdmission({
  application,
  project,
  environment,
  disabled,
  onAdmitted,
}: {
  application: InfrastructurePreparationView;
  project: ProjectDTO;
  environment: EnvironmentView;
  disabled: boolean;
  onAdmitted: (cell: CellProvisionView) => void;
}) {
  const cache = useQueryClient();
  const [selected, setSelected] = useState("");
  const [invalid, setInvalid] = useState(false);
  const databases = useQuery(resource<DatabaseOverviewView>("databases", "/databases"));
  const backend = useQuery(
    resource<BackendConfigurationDTO>(
      `backend-${environment.id}`,
      `/projects/${project.id}/environments/${environment.id}/backend`,
    ),
  );
  const admission = useMutation({
    meta: MANUAL_STEP_UP,
    mutationFn: async (input: ProvisionCellInput) => {
      if (
        !(await confirmIdentity(
          "Provisionner la cellule",
          `${project.name} · ${environmentLabel(environment)}`,
        ))
      )
        return;
      return postCell(cellPath, input, crypto.randomUUID());
    },
    onSuccess: (cell) => {
      if (!cell) return;
      onAdmitted(cell);
      void cache.invalidateQueries();
    },
    onError: () => {
      void cache.invalidateQueries({ queryKey: ["composed-cell", application.allocationId] });
    },
  });
  if (databases.isError)
    return <Failure error={databases.error} retry={() => void databases.refetch()} />;
  if (backend.isError)
    return <Failure error={backend.error} retry={() => void backend.refetch()} />;
  if (!databases.data || !backend.data) return <Loading />;
  const matches = databases.data.preparations.filter(
    (item) =>
      item.projectId === project.id &&
      item.environmentId === environment.id &&
      item.expectedProjectRevision === project.revision &&
      item.expectedEnvironmentRevision === environment.revision &&
      !databases.data.allocations.some(
        (allocation) =>
          allocation.environmentId === environment.id && allocation.state !== "released",
      ),
  );
  const database = matches.find((item) => item.id === selected);
  const configuration = backend.data;
  const unavailable =
    disabled || databases.data.execution !== "qualified" || configuration.state === "held";
  return (
    <form
      className="infra-form"
      aria-label="Admission d’une cellule composée"
      onSubmit={(event) => {
        event.preventDefault();
        if (!database || unavailable || admission.isPending) return;
        const values = new FormData(event.currentTarget);
        const plan = ProvisionCell.safeParse(
          buildPlan(application, database, configuration, values),
        );
        setInvalid(!plan.success);
        if (plan.success) admission.mutate(plan.data);
      }}
    >
      <p className="mono">Docker · {application.hash}</p>
      <label>
        Préparation PostgreSQL
        <select required value={selected} onChange={(event) => setSelected(event.target.value)}>
          <option value="">Choisir une préparation du même environnement</option>
          {matches.map((item) => (
            <option key={item.id} value={item.id}>
              PostgreSQL {item.profile.majorVersion} · {timestamp(item.createdAt)} ·{" "}
              {item.hash.slice(0, 12)}
            </option>
          ))}
        </select>
      </label>
      {database && <p className="mono">PostgreSQL · {database.hash}</p>}
      {!matches.length && <p>Préparez le profil PostgreSQL depuis la page Données.</p>}
      <label>
        Origines autorisées pour le backend, une par ligne
        <textarea
          name="origins"
          required
          rows={2}
          defaultValue={configuration.configuration?.allowedOrigins.join("\n")}
          placeholder="https://app.example.org"
        />
      </label>
      <label className="backend-check">
        <input
          type="checkbox"
          name="registration"
          defaultChecked={configuration.configuration?.registrationEnabled ?? false}
        />
        Autoriser les inscriptions utilisateurs
      </label>
      <p className="muted">Le job Archive traite les événements de création de fichier.</p>
      {unavailable && (
        <p>L’admission exige des préparations courantes et des fournisseurs qualifiés.</p>
      )}
      {invalid && (
        <p role="alert">
          Vérifiez les origines. Utilisez des origines HTTPS exactes ou HTTP en boucle locale.
        </p>
      )}
      {admission.isError && <Failure error={admission.error} />}
      <Button type="submit" disabled={!database || unavailable || admission.isPending}>
        Provisionner la cellule
      </Button>
    </form>
  );
}

function buildPlan(
  application: InfrastructurePreparationView,
  database: DatabasePreparationView,
  backend: BackendConfigurationDTO,
  fields: FormData,
): ProvisionCellInput {
  return {
    application: { preparationId: application.id, expectedHash: application.hash },
    database: { preparationId: database.id, expectedHash: database.hash },
    backend: {
      expectedRevision: backend.revision,
      expectedProjectRevision: database.expectedProjectRevision,
      expectedEnvironmentRevision: database.expectedEnvironmentRevision,
      configuration: {
        maxFileMiB: 1,
        storageMiB: 8,
        maxFiles: 50,
        eventRetention: 100,
        ...backend.configuration,
        enabled: true,
        registrationEnabled: fields.get("registration") === "on",
        allowedOrigins: String(fields.get("origins") ?? "")
          .split(/\r?\n/)
          .map((value) => value.trim())
          .filter(Boolean),
      },
    },
    job: {
      expectedEnvironmentRevision: database.expectedEnvironmentRevision,
      name: "archive",
      handler: "application.archive",
      trigger: { kind: "event", eventType: "file.created" },
      effectPolicy: "idempotent",
      limits: { maxConcurrent: 1, maxAttempts: 2, timeoutSeconds: 30, retentionDays: 1 },
    },
  };
}
