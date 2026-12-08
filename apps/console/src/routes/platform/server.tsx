import type {
  InfrastructureHeadroomView,
  InfrastructureOverviewView,
  ProjectDTO,
} from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { DomainsOverview } from "@/components/domains-overview";
import { Disclosure, Note, Row, Rows, Section } from "@/components/ds/layout";
import { StatusPill } from "@/components/ds/viz";
import { InfrastructureEnvironments, type ServerAction } from "@/components/infra-environments";
import { InfrastructureHeadroomPanel } from "@/components/infra-headroom-panel";
import { InfrastructureInventoryForm } from "@/components/infra-inventory-form";
import { useOwner } from "@/components/owner-gate";
import { ServerPanel } from "@/components/server-panel";
import { Failure, Loading, PageHeading } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { api, resource, timestamp } from "@/lib/api";
import { infrastructureFilesystem, infrastructureReason } from "@/lib/infra-labels";
import { collectedMeasuresServerNote, headroomEvidence } from "@/lib/infra-server-truth";
import { withStepUp } from "@/lib/step-up";
import { useDeployment } from "@/lib/use-deployment";

const VIEWS = {
  etat: "État du serveur",
  capacite: "Capacité et admission",
  environnements: "Environnements",
} as const;
type ServerView = keyof typeof VIEWS;

export const Route = createFileRoute("/platform/server")({
  validateSearch: (search: Record<string, unknown>): { vue?: ServerView } => ({
    vue:
      typeof search.vue === "string" && search.vue in VIEWS
        ? (search.vue as ServerView)
        : undefined,
  }),
  component: Infrastructure,
});

const observationLabels = {
  observed: "Observées",
  stale: "Périmées",
  unknown: "Non collectées",
} as const;

/** A strip tile that names one fact and opens the view where it is managed. */
function Tile({
  label,
  value,
  tone,
  view,
}: {
  label: string;
  value: string;
  tone: "ok" | "warn" | "decl" | "unk";
  view: ServerView;
}) {
  return (
    <Link className="data-tile" to="/platform/server" search={{ vue: view }}>
      <span className="label">{label}</span>
      <span className="data-tile-value">
        <span className={`dot ${tone}`} aria-hidden="true" />
        {value}
      </span>
    </Link>
  );
}

function Infrastructure() {
  const { vue = "etat" } = Route.useSearch();
  const owner = useOwner();
  const deployment = useDeployment();
  const inventory = useQuery(
    resource<InfrastructureOverviewView>("infrastructure", "/infrastructure"),
  );
  const headroom = useQuery(
    resource<InfrastructureHeadroomView>("infrastructure-headroom", "/infrastructure/headroom"),
  );
  const projects = useQuery(resource<ProjectDTO[]>("projects", "/projects"));
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState<Error | null>(null),
    [message, setMessage] = useState("");
  // Every mutation here is imperative: a STEP_UP_REQUIRED refusal opens the passkey sheet and
  // replays the same request (same idempotency key) once the owner confirms.
  const run: ServerAction = async ({ title, path, input, method = "POST", message: done }) => {
    setBusy(true);
    setFailure(null);
    setMessage("");
    const key = crypto.randomUUID();
    try {
      await withStepUp(title, () =>
        api(path, { method, headers: { "idempotency-key": key }, body: JSON.stringify(input) }),
      );
      setMessage(done);
      await Promise.all([inventory.refetch(), headroom.refetch(), owner.refresh()]);
    } catch (error) {
      setFailure(error instanceof Error ? error : new Error("L’action n’a pas abouti."));
    } finally {
      setBusy(false);
    }
  };
  const data = inventory.data;
  return (
    <>
      <PageHeading
        eyebrow="Plateforme"
        title="Serveur"
        description="Mesures réelles, inventaire souhaité et préparation isolée des environnements."
      />
      {failure && <Failure error={failure} />}
      {message && (
        <p role="status" className="success-message">
          {message}
        </p>
      )}
      {inventory.isPending ? (
        <Loading />
      ) : inventory.isError ? (
        <Failure error={inventory.error} retry={() => void inventory.refetch()} />
      ) : (
        data && (
          <>
            <section className="data-strip" aria-label="État de l’exécution">
              <div className={`data-tile lead ${data.executionAvailable ? "" : "decl"}`}>
                <span className="label">Exécution des environnements</span>
                <h2 className="data-tile-value">
                  <span
                    className={`dot ${data.executionAvailable ? "ok" : "decl"}`}
                    aria-hidden="true"
                  />
                  {data.executionAvailable ? "Admission disponible" : "Exécution non qualifiée"}
                </h2>
                <p className="data-tile-note">
                  {deployment.isLocal
                    ? "Le contrôleur local ne certifie ni le serveur dédié, ni les quotas persistants, ni le filtrage réseau."
                    : "Quotas persistants, filtrage réseau IPv4/IPv6 et exécution isolée restent à qualifier sur le serveur."}
                </p>
              </div>
              <Tile
                label="Mesures"
                value={observationLabels[data.observationState]}
                tone={
                  data.observationState === "observed"
                    ? "ok"
                    : data.observationState === "stale"
                      ? "warn"
                      : "unk"
                }
                view="etat"
              />
              <Tile
                label="Inventaire"
                value={data.desired ? `Déclaré · révision ${data.revision}` : "Non déclaré"}
                tone={data.desired ? "decl" : "unk"}
                view="capacite"
              />
              <Tile
                label="Admission"
                value={
                  !headroom.data
                    ? "Inconnue"
                    : headroom.data.admission.state === "paused"
                      ? "Suspendue"
                      : "Ouverte"
                }
                tone={
                  !headroom.data
                    ? "unk"
                    : headroom.data.admission.state === "paused"
                      ? "warn"
                      : "ok"
                }
                view="capacite"
              />
            </section>
            <p className="ds-note data-strip-note">
              {deployment.isLocal
                ? "Un seul hôte Proxmox : VM professionnelle, VM jeux et éventuelle VM tâche. Les cellules restent dans la VM professionnelle."
                : "Un seul serveur dédié : VM professionnelle (console, API, cellules et services), VM jeux et, si déclarée, VM tâche jetable."}
            </p>
            <nav className="seg page-tabs" aria-label="Vues du serveur">
              {(Object.keys(VIEWS) as ServerView[]).map((key) => (
                <Link
                  key={key}
                  to="/platform/server"
                  search={{ vue: key }}
                  aria-current={vue === key ? "page" : undefined}
                >
                  {VIEWS[key]}
                </Link>
              ))}
            </nav>
            {vue === "etat" && (
              <div className="section-gap">
                <ServerPanel />
                <CollectedMeasures data={data} busy={busy} run={run} />
                <DomainsOverview />
              </div>
            )}
            {vue === "capacite" && (
              <div className="section-gap">
                <Section
                  title="Admission et isolation"
                  count={data.executionReasons.length}
                  description="Une préparation ne réserve rien. Une admission réserve atomiquement CPU, mémoire, PID, données et sous-réseaux privés ; un résultat incertain garde ses réservations jusqu’à preuve exacte."
                >
                  {data.executionReasons.length ? (
                    <ul className="ds-checklist">
                      {data.executionReasons.map((reason) => (
                        <li key={reason} title={reason}>
                          <span className="dot decl" aria-hidden="true" />
                          {infrastructureReason(reason)}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <Note>Aucune condition manquante.</Note>
                  )}
                  <Note>
                    Aucun port public, base de données, accès administrateur ou service du serveur
                    n’est publié par ce parcours.
                  </Note>
                </Section>
                {headroom.data && (
                  <InfrastructureHeadroomPanel
                    data={headroom.data}
                    busy={busy}
                    evidence={headroomEvidence(deployment.isServer, data)}
                    onAdmission={(state, reason) =>
                      void run({
                        title:
                          state === "paused" ? "Suspendre l’admission" : "Reprendre l’admission",
                        path: "/infrastructure/admission",
                        method: "PUT",
                        input: {
                          expectedRevision: headroom.data?.admission.revision ?? 0,
                          state,
                          reason,
                        },
                        message:
                          state === "paused" ? "Admission suspendue." : "Admission rouverte.",
                      })
                    }
                  />
                )}
                <DesiredInventory data={data} busy={busy} run={run} />
              </div>
            )}
            {vue === "environnements" && (
              <InfrastructureEnvironments
                data={data}
                projects={projects.data ?? []}
                projectsError={projects.error}
                busy={busy}
                run={run}
              />
            )}
          </>
        )
      )}
    </>
  );
}

function CollectedMeasures({
  data,
  busy,
  run,
}: {
  data: InfrastructureOverviewView;
  busy: boolean;
  run: ServerAction;
}) {
  const deployment = useDeployment();
  const observation = data.observation;
  return (
    <Section
      title="Mesures collectées"
      description="Relevé enregistré pour le calcul de marge et l’admission."
      actions={
        <Button
          variant="outline"
          disabled={busy}
          onClick={() =>
            void run({
              title: "Actualiser les mesures",
              path: "/infrastructure/refresh",
              input: { expectedRevision: data.observationRevision },
              message: deployment.isLocal
                ? "Mesures locales actualisées. La qualification du serveur reste distincte."
                : "Mesures actualisées. La qualification de l’exécution reste distincte.",
            })
          }
        >
          <RefreshCw size={15} />
          Actualiser les mesures
        </Button>
      }
    >
      {observation ? (
        <>
          <div className="ds-row-title">
            <h3 className="ds-row-heading">
              {observation.target === "development-controller"
                ? "PC de développement local"
                : "VM professionnelle observée"}
            </h3>
            <StatusPill tone={data.observationState === "stale" ? "warn" : "ok"}>
              {data.observationState === "stale" ? "Mesures périmées" : "Observé"}
            </StatusPill>
          </div>
          <Rows label="Mesures collectées">
            <Row title="Plateforme" aside={<span>{observation.platform}</span>} />
            <Row
              title="CPU disponible"
              aside={<span>{observation.capacity.cpuMilliCores} millicœurs</span>}
            />
            <Row title="Mémoire totale" aside={<span>{observation.capacity.memoryMiB} MiB</span>} />
            <Row
              title="Plafond PID mesuré"
              aside={<span>{observation.capacity.pids ?? "Indisponible"}</span>}
            />
            {observation.filesystem && (
              <Row
                title={infrastructureFilesystem(observation.filesystem.label)}
                meta="Espace du système de fichiers, quota non certifié."
                aside={
                  <span>
                    {observation.filesystem.availableGiB} GiB libres sur{" "}
                    {observation.filesystem.totalGiB} GiB
                  </span>
                }
              />
            )}
          </Rows>
          <Note>
            Source : {observation.source} · {observation.version} · révision{" "}
            {data.observationRevision} · {timestamp(observation.observedAt)}
          </Note>
        </>
      ) : (
        <Note>
          {deployment.isServer
            ? collectedMeasuresServerNote
            : "Aucune mesure collectée. Les capacités du serveur dédié restent inconnues."}
        </Note>
      )}
    </Section>
  );
}

function DesiredInventory({
  data,
  busy,
  run,
}: {
  data: InfrastructureOverviewView;
  busy: boolean;
  run: ServerAction;
}) {
  const deployment = useDeployment();
  const desired = data.desired;
  const form = (
    <InfrastructureInventoryForm
      key={`${data.revision}-${deployment.mode ?? "unknown"}`}
      serverDefaults={deployment.isServer}
      overview={data}
      disabled={busy}
      save={(input) =>
        run({
          title: "Enregistrer l’inventaire souhaité",
          path: "/infrastructure/inventory",
          method: "PUT",
          input,
          message:
            "Inventaire souhaité enregistré. Les mesures et la qualification restent indépendantes.",
        })
      }
    />
  );
  return (
    <div id="inventaire-souhaite">
      <Section
        title="Inventaire souhaité"
        actions={
          <StatusPill tone={desired ? "decl" : "unk"}>
            {desired ? `Déclaré · révision ${data.revision}` : "Non déclaré"}
          </StatusPill>
        }
        description={
          desired
            ? `${desired.host.name} · ${desired.guests.length} VM prévues · pool ${desired.pool.capacity.memoryMiB} MiB / ${desired.pool.capacity.storageGiB} GiB · ${desired.publicIpv4Count} IPv4 publique(s) souhaitée(s).`
            : "Déclarez la topologie du serveur : hôte, VM et pool professionnel."
        }
      >
        {desired ? <Disclosure label={`Modifier ${desired.host.name}`}>{form}</Disclosure> : form}
      </Section>
    </div>
  );
}
