import type { InfrastructureOverviewView, ProjectDTO } from "@godseye/contracts";
import { Link } from "@tanstack/react-router";
import { ComposedCellPanel } from "@/components/composed-cell-panel";
import { Note, Row, Rows, Section } from "@/components/ds/layout";
import { StatusPill, type Tone } from "@/components/ds/viz";
import { InfrastructureWorkloadForm } from "@/components/infra-workload-form";
import { EmptyState, Failure } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { infrastructureStates } from "@/lib/infra-labels";

/** One server mutation: action title for the passkey sheet, endpoint, body and success message. */
export type ServerAction = (action: {
  title: string;
  path: string;
  input: unknown;
  method?: "POST" | "PUT";
  message: string;
}) => Promise<void>;

type Allocation = InfrastructureOverviewView["allocations"][number];
const allocationTones: Record<Allocation["state"], Tone> = {
  reserved: "decl",
  provisioning: "decl",
  verified: "ok",
  unknown: "warn",
  quarantined: "danger",
  released: "unk",
};

/** Environments view of the server page: prepare, admit, compose and follow reservations. */
export function InfrastructureEnvironments({
  data,
  projects,
  projectsError,
  busy,
  run,
}: {
  data: InfrastructureOverviewView;
  projects: ProjectDTO[];
  projectsError: Error | null;
  busy: boolean;
  run: ServerAction;
}) {
  const projectName = (id: string) => projects.find((project) => project.id === id)?.name ?? id;
  return (
    <div className="section-gap">
      <Section
        title="Préparer un environnement"
        description="Compile un profil immuable à partir d’une image OCI épinglée par son empreinte."
      >
        {!data.desired && (
          <Note>
            Déclarez d’abord l’
            <Link className="link" to="/platform/server" search={{ vue: "capacite" }}>
              inventaire souhaité
            </Link>
            .
          </Note>
        )}
        {projectsError ? (
          <Failure error={projectsError} />
        ) : !projects.length ? (
          <Note>Créez un projet avant de préparer son environnement.</Note>
        ) : (
          <InfrastructureWorkloadForm
            projects={projects}
            disabled={busy || !data.desired}
            prepare={(input) =>
              run({
                title: "Préparer l’environnement",
                path: "/infrastructure/preparations",
                input,
                message: "Préparation immuable enregistrée. Aucune application n’a démarré.",
              })
            }
          />
        )}
      </Section>
      <Section title="Préparations immuables" count={data.preparations.length}>
        {!data.preparations.length ? (
          <EmptyState
            title="Aucune préparation"
            description="Compilez un profil d’application à partir d’une image OCI épinglée par son empreinte."
          />
        ) : (
          <Rows label="Préparations immuables">
            {data.preparations.map((preparation) => {
              const occupied = data.allocations.some(
                (allocation) =>
                  allocation.environmentId === preparation.environmentId &&
                  allocation.state !== "released",
              );
              return (
                <Row
                  key={preparation.id}
                  title={
                    <h3 className="ds-row-heading">
                      Préparé · {projectName(preparation.projectId)}
                    </h3>
                  }
                  meta={
                    <>
                      <span className="mono">{preparation.manifest.image}</span>
                      <br />
                      {preparation.manifest.network.ipv4Subnet} ·{" "}
                      {preparation.manifest.network.ipv6Subnet} · allocation{" "}
                      <span className="mono">{preparation.allocationId.slice(0, 8)}</span> ·
                      empreinte <span className="mono">{preparation.hash.slice(0, 12)}</span>
                    </>
                  }
                  aside={
                    <Button
                      disabled={busy || !data.executionAvailable || occupied}
                      title={
                        !data.executionAvailable
                          ? "Exécution non qualifiée"
                          : occupied
                            ? "Une réservation existe déjà pour cet environnement"
                            : undefined
                      }
                      onClick={() =>
                        void run({
                          title: "Admettre cette préparation",
                          path: "/infrastructure/admissions",
                          input: { preparationId: preparation.id, expectedHash: preparation.hash },
                          message:
                            "Admission enregistrée. Le résultat sera vérifié après inspection effective.",
                        })
                      }
                    >
                      Admettre cette préparation
                    </Button>
                  }
                />
              );
            })}
          </Rows>
        )}
      </Section>
      <ComposedCellPanel infrastructure={data} projects={projects} />
      <Section title="Allocations et réservations" count={data.allocations.length}>
        {!data.allocations.length ? (
          <Note>
            Aucune réservation physique. Les préparations ne provisionnent pas le serveur.
          </Note>
        ) : (
          <Rows label="Allocations et réservations">
            {data.allocations.map((allocation) => (
              <AllocationRow key={allocation.id} allocation={allocation} busy={busy} run={run} />
            ))}
          </Rows>
        )}
      </Section>
    </div>
  );
}

function AllocationRow({
  allocation,
  busy,
  run,
}: {
  allocation: Allocation;
  busy: boolean;
  run: ServerAction;
}) {
  const uncertain = allocation.state === "unknown" || allocation.state === "quarantined";
  const runId = allocation.state !== "released" ? allocation.runId : null;
  const notes = [
    allocation.reason,
    allocation.cleanupState === "pending" &&
      "Arrêt de protection incertain ; vérification requise, réservation conservée.",
    allocation.cleanupState === "stopped" &&
      "Application arrêtée par protection ; données et réservations conservées.",
    uncertain && "Réservation conservée ; une preuve exacte d’état ou d’absence est nécessaire.",
  ].filter((note): note is string => Boolean(note));
  return (
    <Row
      title={
        <>
          <StatusPill tone={allocationTones[allocation.state]}>
            {infrastructureStates[allocation.state]}
          </StatusPill>
          <span className="mono">{allocation.id}</span>
        </>
      }
      meta={`${allocation.ipv4Subnet} · ${allocation.ipv6Subnet}`}
      aside={
        runId && (
          <>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run({
                  title: "Annuler l’autorité",
                  path: `/foundation/runs/${runId}/cancel`,
                  input: {},
                  message: "Autorité annulée. Les effets incertains et les données sont conservés.",
                })
              }
            >
              Annuler l’autorité
            </Button>
            {uncertain && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run({
                    title: "Réconcilier",
                    path: `/foundation/runs/${runId}/reconcile`,
                    input: {},
                    message: "Réconciliation demandée ; aucune recréation automatique.",
                  })
                }
              >
                Réconcilier
              </Button>
            )}
          </>
        )
      }
    >
      {notes.length > 0 &&
        notes.map((note) => (
          <p key={note} className="ds-note">
            {note}
          </p>
        ))}
    </Row>
  );
}
