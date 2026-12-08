import type { LifecycleBlockerView, ProjectLifecycleView, ProjectView } from "@godseye/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, resource, timestamp } from "@/lib/api";
import { Field, FormActions, Row, Rows, Section } from "./ds/layout";
import { Failure, Loading } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type Lifecycle = ProjectLifecycleView;
type ServiceState = Lifecycle["services"][number]["state"];

const serviceLabels: Record<Lifecycle["services"][number]["service"], string> = {
  jobs: "Jobs et outbox",
  backend: "Backend applicatif",
  delivery: "Livraison",
  databases: "Bases de données",
  cells: "Cellules d’exécution",
  backups: "Sauvegardes",
};
const blockerLabels: Record<LifecycleBlockerView["code"], string> = {
  SUSPEND_REQUIRED: "Suspendez le projet avant d’engager sa suppression.",
  EXPORT_REQUIRED: "Exportez la révision actuelle avant la quarantaine.",
  ACTIVE_JOB_RUNS: "Des exécutions de jobs sont actives ou incertaines.",
  ACTIVE_OUTBOX_EFFECTS: "Des effets sortants sont en cours ou à réconcilier.",
  ACTIVE_OPERATIONS: "Des opérations sont en cours ou à réconcilier.",
  ACTIVE_ROTATIONS: "Des rotations de rôles de base sont à résoudre.",
  UNCONFIRMED_ALLOCATIONS: "L’état physique de certaines allocations reste à confirmer.",
  RETENTION_ACTIVE: "Le délai de quarantaine n’est pas écoulé.",
  RESIDUAL_RESOURCES: "Des ressources physiques doivent d’abord être libérées.",
  ALREADY_PURGED: "Ce projet est déjà purgé.",
};
const stateLabels: Record<ServiceState, string> = {
  enforced: "Bloqué par la plateforme",
  "pending-provider": "Action fournisseur requise",
  none: "Sans objet",
};
const stateTones: Record<ServiceState, string> = {
  enforced: "ok",
  "pending-provider": "warn",
  none: "decl",
};
const residualLabels = {
  database: "Base",
  cell: "Cellule",
  "delivery-run": "Livraison",
  preview: "Preview",
  backup: "Sauvegarde",
} as const;
const PHASES = [
  { key: "active", label: "Actif" },
  { key: "suspended", label: "Suspendu" },
  { key: "quarantined", label: "En quarantaine" },
  { key: "purged", label: "Purgé" },
] as const;
const NEXT_STEP: Record<Lifecycle["phase"], { title: string; text: string }> = {
  active: {
    title: "Suspendre le projet",
    text: "La suspension bloque l’admission et demande l’arrêt des cellules vérifiées. Les ressources et les données sont conservées.",
  },
  suspended: {
    title: "Mettre en quarantaine",
    text: "Exportez la révision actuelle, puis placez le projet en quarantaine. Elle reste réversible jusqu’à la purge.",
  },
  quarantined: {
    title: "Purger ou annuler",
    text: "La purge libère les ressources et efface le projet. Elle n’est possible qu’après le délai de quarantaine.",
  },
  purged: { title: "Projet purgé", text: "Aucune action n’est plus possible sur ce projet." },
};
const post = (path: string, body: unknown) =>
  api<Lifecycle>(path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "idempotency-key": crypto.randomUUID() },
  });
const STOP_REFRESH_MS = 5_000;

function PhaseTrack({ phase }: { phase: Lifecycle["phase"] }) {
  const current = PHASES.findIndex((item) => item.key === phase);
  return (
    <ol className="ds-phases" aria-label="Étapes de suppression">
      {PHASES.map((item, index) => (
        <li
          key={item.key}
          className={`ds-phase ${index < current ? "done" : ""} ${index === current ? "current" : ""} ${index === current && index >= 2 ? "danger" : ""}`}
          aria-current={index === current ? "step" : undefined}
        >
          {item.label}
        </li>
      ))}
    </ol>
  );
}

function ServiceRows({ lifecycle }: { lifecycle: Lifecycle }) {
  return (
    <Rows label="Couverture des services">
      {lifecycle.services.map((service) => {
        const stopped = service.service === "cells" && service.state === "enforced";
        const tone = stateTones[service.state];
        return (
          <Row
            key={service.service}
            title={serviceLabels[service.service]}
            meta={service.state === "none" ? undefined : service.detail}
            aside={
              <span className={`pill-status ${tone}`}>
                <span className={`dot ${tone}`} aria-hidden="true" />
                {stopped ? "Arrêt confirmé" : stateLabels[service.state]}
              </span>
            }
          />
        );
      })}
    </Rows>
  );
}

/** Staged deletion: where the project stands, the one next step, then the evidence. */
export function LifecyclePanel({ project }: { project: ProjectView }) {
  const view = useQuery({
    ...resource<Lifecycle>(`lifecycle-${project.id}`, `/projects/${project.id}/lifecycle`),
    refetchInterval: (query) =>
      query.state.data?.services.some(
        (service) => service.service === "cells" && service.state === "pending-provider",
      )
        ? STOP_REFRESH_MS
        : false,
  });
  const cache = useQueryClient();
  const [confirmation, setConfirmation] = useState("");
  // Quarantine and purge need a recent passkey: a refusal opens the shell's sheet, then retries.
  const mutation = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) => post(path, body),
    onSuccess: () => cache.invalidateQueries(),
  });
  if (view.isPending) return <Loading />;
  if (view.isError) return <Failure error={view.error} retry={() => void view.refetch()} />;
  const lifecycle = view.data;
  const base = `/projects/${project.id}`;
  const latest = lifecycle.exports.find((item) => item.projectRevision === lifecycle.revision);
  const busy = mutation.isPending;
  const run = (action: string, extra: Record<string, unknown> = {}) =>
    mutation.mutate({
      path: `${base}/lifecycle/${action}`,
      body: { expectedRevision: lifecycle.revision, ...extra },
    });
  const exportMetadata = () =>
    mutation.mutate({ path: `${base}/exports`, body: { expectedRevision: lifecycle.revision } });
  const next = NEXT_STEP[lifecycle.phase];
  return (
    <section aria-label="Cycle de vie du projet" className="section-gap">
      <Section
        title="Cycle de vie"
        actions={
          <span className="faint small mono">
            révision {lifecycle.revision}
            {lifecycle.purgeAfter &&
              ` · Purge possible après le ${timestamp(lifecycle.purgeAfter)}`}
          </span>
        }
      >
        <PhaseTrack phase={lifecycle.phase} />
      </Section>

      {mutation.isError && <Failure error={mutation.error} />}

      <Section
        title={next.title}
        description={next.text}
        tone={lifecycle.phase === "quarantined" ? "danger" : undefined}
      >
        {lifecycle.blockers.length > 0 && (
          <ul aria-label="Conditions manquantes" className="ds-checklist">
            {lifecycle.blockers.map((blocker) => (
              <li key={blocker.code}>
                <span className="dot warn" aria-hidden="true" />
                {blockerLabels[blocker.code]}
                {blocker.count > 1 ? ` (${blocker.count})` : ""}
              </li>
            ))}
          </ul>
        )}
        <div className="inline-actions">
          {lifecycle.phase === "active" && (
            <Button
              disabled={busy}
              onClick={() => run("suspend", { reason: "Suspension demandée par le propriétaire" })}
            >
              Suspendre le projet
            </Button>
          )}
          {lifecycle.phase === "suspended" && (
            <Button
              variant="destructive"
              disabled={busy || !lifecycle.quarantinable || !latest}
              onClick={() =>
                latest &&
                run("quarantine", {
                  exportId: latest.id,
                  reason: "Suppression progressive demandée par le propriétaire",
                })
              }
            >
              Mettre en quarantaine
            </Button>
          )}
          {lifecycle.phase !== "purged" && (
            <Button variant="outline" disabled={busy} onClick={exportMetadata}>
              Exporter les métadonnées
            </Button>
          )}
          {lifecycle.phase === "suspended" && (
            <Button variant="ghost" disabled={busy} onClick={() => run("resume")}>
              Rouvrir l’admission
            </Button>
          )}
          {lifecycle.phase === "quarantined" && (
            <Button variant="outline" disabled={busy} onClick={() => run("release")}>
              Annuler la quarantaine
            </Button>
          )}
        </div>
        {lifecycle.phase === "quarantined" && (
          <form
            className="ds-form ds-danger-zone"
            aria-label="Purger le projet"
            onSubmit={(event) => {
              event.preventDefault();
              run("purge", { confirmSlug: confirmation });
            }}
          >
            <Field
              id="purge-confirmation"
              label={`Saisissez l’identifiant « ${lifecycle.slug} » pour confirmer`}
              hint="Irréversible. Votre clé d’accès vous sera demandée."
            >
              <Input
                id="purge-confirmation"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <FormActions>
              <Button
                type="submit"
                variant="destructive"
                disabled={busy || confirmation !== lifecycle.slug}
              >
                Purger définitivement
              </Button>
            </FormActions>
          </form>
        )}
      </Section>

      <div className="two">
        <Section title="Services concernés">
          <ServiceRows lifecycle={lifecycle} />
        </Section>
        <Section title="Ressources restantes" count={lifecycle.residual.length}>
          {lifecycle.residual.length === 0 ? (
            <p className="ds-empty-line">
              Aucune ressource physique enregistrée : la purge n’est pas bloquée par des ressources.
            </p>
          ) : (
            <Rows label="Ressources restantes">
              {lifecycle.residual.map((item) => (
                <Row
                  key={`${item.kind}-${item.id}`}
                  title={residualLabels[item.kind]}
                  aside={<span className="tag mono">{item.state}</span>}
                />
              ))}
            </Rows>
          )}
        </Section>
      </div>

      {lifecycle.exports.length > 0 && (
        <Section title="Exports de métadonnées" count={lifecycle.exports.length}>
          <Rows label="Exports de métadonnées">
            {lifecycle.exports.map((item) => (
              <Row
                key={item.id}
                title={`Révision ${item.projectRevision}`}
                meta={timestamp(item.createdAt)}
                aside={<span className="mono faint">{item.digest.slice(0, 12)}</span>}
              />
            ))}
          </Rows>
        </Section>
      )}
    </section>
  );
}
