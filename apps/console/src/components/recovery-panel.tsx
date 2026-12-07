import type { DatabaseOverviewView, ProjectDTO, RecoveryOverviewView } from "@godseye/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, resource, timestamp } from "@/lib/api";
import { ordinaryEnvironment } from "@/lib/environment-labels";
import { Field, FieldGrid, FormActions, Section } from "./ds/layout";
import { RecoveryActivationForm } from "./recovery-activation-form";
import { EmptyState, Failure, Loading, Status } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type Recovery = RecoveryOverviewView;
type RecoveryPreparation = Recovery["preparations"][number];
type BackupResult = Recovery["backups"][number];

const policyFields = [
  { key: "fullRetention", label: "Générations complètes conservées", value: 4, min: 2, max: 4 },
  { key: "differentialRetention", label: "Différentielles conservées", value: 7, min: 1, max: 30 },
  { key: "repositoryGiB", label: "Dépôt réservé (GiB)", value: 8, min: 1, max: 16384 },
  { key: "stagingGiB", label: "Espace de préparation (GiB)", value: 2, min: 1, max: 4096 },
  { key: "archiveHeadroomGiB", label: "Marge WAL (GiB)", value: 1, min: 1, max: 1024 },
  {
    key: "maxArchiveAgeSeconds",
    label: "Fraîcheur archive maximale (secondes)",
    value: 300,
    min: 60,
    max: 86400,
  },
] as const;
const preparationTitle = (preparation: RecoveryPreparation) =>
  preparation.kind === "restore"
    ? `Restauration · ${preparation.name}`
    : preparation.kind === "check"
      ? "Vérification de l’archive"
      : preparation.kind === "full"
        ? "Sauvegarde complète"
        : "Sauvegarde différentielle";
type Post = (path: string, body: unknown) => void;

/** What the recovery authority can and cannot do today, one fact per line. */
function RecoveryFacts({ overview }: { overview: Recovery }) {
  const facts = [
    "Les préparations décrivent une sauvegarde physique complète ou différentielle et son dépôt chiffré. L’exécution exige un fournisseur privé qualifié et une capacité réservée.",
    "Restauration dans un nouvel environnement en maintien de récupération : base en lecture seule, applications, tâches, agents et accès de service bloqués. La source est conservée.",
    overview.activation === "blocked"
      ? "Activation bloquée : fichiers, authentification, configuration, historique des effets et arrêt des producteurs restent à qualifier."
      : "Activation possible uniquement après confirmation du propriétaire : la source est isolée, la base restaurée promue puis désignée active. Fichiers, authentification et configuration ne sont pas restaurés.",
    "Politique préparée : complète hebdomadaire, différentielle quotidienne, archivage continu. Aucun ordonnanceur automatique qualifié n’exécute cette politique.",
  ];
  const qualified = overview.execution === "qualified";
  return (
    <div className="stack">
      <h3 className="recovery-state">
        <span className={`dot ${qualified ? "ok" : "decl"}`} aria-hidden="true" />
        {qualified ? "Autorité de sauvegarde vérifiée" : "Exécution de sauvegarde à qualifier"}
      </h3>
      <ul className="ds-checklist">
        {facts.map((fact) => (
          <li key={fact}>
            <span className="dot" aria-hidden="true" />
            {fact}
          </li>
        ))}
      </ul>
    </div>
  );
}

function PreparationCard({
  preparation,
  overview,
  projects,
  fresh,
  disabled,
  post,
}: {
  preparation: RecoveryPreparation;
  overview: Recovery;
  projects: ProjectDTO[];
  fresh: boolean;
  disabled: boolean;
  post: Post;
}) {
  const run = overview.runs.find((row) => row.preparationId === preparation.id);
  const project = projects.find((p) => p.id === preparation.projectId);
  const source = project?.environments.find((e) => e.id === preparation.sourceEnvironmentId);
  const restored = project?.environments.find((e) => e.id === preparation.environmentId);
  const current =
    project?.revision === preparation.expectedProjectRevision &&
    source?.revision === preparation.expectedEnvironmentRevision;
  return (
    <section className="panel environment-card profile-card">
      <div className="environment-heading">
        <h3>{preparationTitle(preparation)}</h3>
        <Status value={run?.state ?? "planned"} />
      </div>
      <dl>
        <div>
          <dt>Dépôt</dt>
          <dd>{preparation.policy.repositoryGiB} GiB</dd>
        </div>
        <div>
          <dt>Préparation</dt>
          <dd>{preparation.policy.stagingGiB} GiB</dd>
        </div>
        <div>
          <dt>Marge WAL</dt>
          <dd>{preparation.policy.archiveHeadroomGiB} GiB</dd>
        </div>
      </dl>
      <p className="ds-note">
        <span>
          <span className="mono">{preparation.hash.slice(0, 12)}</span> ·{" "}
          {timestamp(preparation.createdAt)}
        </span>
      </p>
      {preparation.kind === "restore" && (
        <p className="ds-note">
          Maintien de récupération permanent. Identité et catalogue PostgreSQL issus de la source ;
          volumes et réseau distincts.
          {overview.activation === "blocked"
            ? " Activation indisponible."
            : " Activation soumise à la confirmation du propriétaire."}
        </p>
      )}
      {preparation.kind === "restore" &&
        run?.state === "restore-verified" &&
        project &&
        restored?.recoveryHold &&
        restored.kind === "recovery" &&
        overview.activation !== "blocked" && (
          <RecoveryActivationForm project={project} environment={restored} fresh={fresh} />
        )}
      {run?.state === "unknown" && (
        <p className="callout" role="status">
          Résultat incertain : toutes les réservations sont conservées. Rapprochement requis dans
          les opérations, sans répétition automatique.
        </p>
      )}
      {!current && (
        <p className="ds-note">
          Les révisions ont changé. Une nouvelle préparation est nécessaire.
        </p>
      )}
      {!run && (
        <div className="inline-actions">
          <Button
            disabled={disabled || !current || overview.execution !== "qualified"}
            onClick={() =>
              post("/recovery/admissions", {
                preparationId: preparation.id,
                expectedHash: preparation.hash,
              })
            }
          >
            Confirmer cette préparation
          </Button>
        </div>
      )}
    </section>
  );
}

function BackupCard({
  row,
  projects,
  disabled,
  post,
}: {
  row: BackupResult;
  projects: ProjectDTO[];
  disabled: boolean;
  post: Post;
}) {
  return (
    <section className="panel environment-card profile-card">
      <div className="environment-heading">
        <h3>Résultat de sauvegarde</h3>
        <Status value={row.status} />
      </div>
      <dl className="kv kv-wide">
        <div>
          <dt>Créée</dt>
          <dd>{timestamp(row.createdAt)}</dd>
        </div>
        <div>
          <dt>Archive vérifiée</dt>
          <dd>{timestamp(row.archiveCheckedAt)}</dd>
        </div>
        <div>
          <dt>Base</dt>
          <dd>{timestamp(row.coverage.databaseAt)}</dd>
        </div>
        {row.recoverableFrom && row.recoverableTo && (
          <div>
            <dt>Archive prouvée</dt>
            <dd>
              du {timestamp(row.recoverableFrom)} au {timestamp(row.recoverableTo)}
            </dd>
          </div>
        )}
        {row.verifiedAt && (
          <div>
            <dt>Restauration vérifiée</dt>
            <dd>{timestamp(row.verifiedAt)} ; environnement maintenu isolé</dd>
          </div>
        )}
      </dl>
      <p className="ds-note">
        Fichiers, authentification, configuration : absents. Historique des effets et producteurs :
        non qualifiés.
      </p>
      <div className="inline-actions">
        <Button
          variant="outline"
          disabled={disabled}
          onClick={() => {
            const project = projects.find((p) => p.id === row.projectId);
            const environment = project?.environments.find((e) => e.id === row.environmentId);
            if (!project || !environment) return;
            post("/recovery/archives/preparations", {
              projectId: row.projectId,
              sourceEnvironmentId: row.environmentId,
              backupId: row.id,
              expectedProjectRevision: project.revision,
              expectedEnvironmentRevision: environment.revision,
            });
          }}
        >
          Préparer une vérification d’archive
        </Button>
      </div>
    </section>
  );
}

/**
 * Restauration view of the data page: the authority's limits, the two preparation forms side by
 * side, then preparations and retained backup results. Sensitive actions ask for a recent passkey
 * through the shell's confirmation sheet; only the activation form keeps its own freshness check.
 */
export function RecoveryPanel({
  projects,
  databases,
  fresh,
}: {
  projects: ProjectDTO[];
  databases: DatabaseOverviewView;
  fresh: boolean;
}) {
  const overview = useQuery(resource<Recovery>("recovery", "/recovery"));
  const cache = useQueryClient();
  const [sourceId, setSourceId] = useState(""),
    [backupId, setBackupId] = useState("");
  const mutation = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) =>
      api(path, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "idempotency-key": crypto.randomUUID() },
      }),
    onSuccess: () => cache.invalidateQueries(),
  });
  if (overview.isPending) return <Loading />;
  if (overview.isError)
    return <Failure error={overview.error} retry={() => void overview.refetch()} />;
  const post: Post = (path, body) => mutation.mutate({ path, body });
  const sources = databases.allocations.filter(
    (row) =>
      row.state === "ready" &&
      projects.some(
        (project) =>
          project.id === row.projectId &&
          project.environments.some(
            (environment) =>
              environment.id === row.environmentId && ordinaryEnvironment(environment),
          ),
      ),
  );
  const source = sources.find((row) => row.id === sourceId) ?? sources[0];
  const project = projects.find((row) => row.id === source?.projectId);
  const environment = project?.environments.find((row) => row.id === source?.environmentId);
  const backups = overview.data.backups.filter(
    (row) =>
      row.recoverableFrom &&
      row.recoverableTo &&
      ["archive-healthy", "restore-verified"].includes(row.status),
  );
  const backup = backups.find((row) => row.id === backupId) ?? backups[0];
  const restoreProject = projects.find((row) => row.id === backup?.projectId);
  const restoreEnvironment = restoreProject?.environments.find(
    (row) => row.id === backup?.environmentId,
  );
  const disabled = mutation.isPending;
  const sourceName = (projectId: string, environmentId: string) => {
    const owner = projects.find((p) => p.id === projectId);
    return `${owner?.name} · ${owner?.environments.find((e) => e.id === environmentId)?.name}`;
  };
  return (
    <div className="section-gap">
      <Section title="Sauvegardes et restauration isolée">
        <RecoveryFacts overview={overview.data} />
      </Section>
      {mutation.isError && <Failure error={mutation.error} />}
      {mutation.isSuccess && (
        <p role="status" className="success-message">
          Demande de récupération enregistrée. Consultez l’état vérifié plus bas.
        </p>
      )}
      <div className="two">
        <Section title="Préparer une sauvegarde physique">
          <form
            key={`backup-${source?.id}-${project?.revision}-${environment?.revision}`}
            className="ds-form"
            aria-label="Préparer une sauvegarde physique"
            onSubmit={(event) => {
              event.preventDefault();
              if (!source || !project || !environment) return;
              const form = new FormData(event.currentTarget);
              post("/recovery/backups/preparations", {
                projectId: project.id,
                environmentId: environment.id,
                sourceAllocationId: source.id,
                expectedProjectRevision: project.revision,
                expectedEnvironmentRevision: environment.revision,
                kind: form.get("kind"),
                policy: Object.fromEntries(
                  policyFields.map(({ key }) => [key, Number(form.get(key))]),
                ),
              });
            }}
          >
            <FieldGrid pairs>
              <Field id="recovery-source" label="Base source vérifiée">
                <select
                  id="recovery-source"
                  required
                  value={source?.id ?? ""}
                  onChange={(event) => setSourceId(event.target.value)}
                >
                  <option value="" disabled>
                    Choisir une base source
                  </option>
                  {sources.map((row) => (
                    <option key={row.id} value={row.id}>
                      {sourceName(row.projectId, row.environmentId)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field id="recovery-kind" label="Type de sauvegarde">
                <select id="recovery-kind" name="kind" defaultValue="full">
                  <option value="full">Complète</option>
                  <option value="diff">Différentielle</option>
                </select>
              </Field>
            </FieldGrid>
            <FieldGrid pairs>
              {policyFields.map((field) => (
                <Field key={field.key} id={`recovery-${field.key}`} label={field.label}>
                  <Input
                    id={`recovery-${field.key}`}
                    name={field.key}
                    type="number"
                    required
                    min={field.min}
                    max={field.max}
                    defaultValue={field.value}
                  />
                </Field>
              ))}
            </FieldGrid>
            <FormActions
              note={
                source
                  ? undefined
                  : "Aucune base source vérifiée. Provisionnez et vérifiez une base indépendante avant de préparer sa sauvegarde."
              }
            >
              <Button type="submit" disabled={disabled || !source}>
                Préparer la sauvegarde
              </Button>
            </FormActions>
          </form>
        </Section>
        <Section title="Préparer un nouvel environnement restauré">
          <form
            key={`restore-${backup?.id}-${restoreProject?.revision}-${restoreEnvironment?.revision}`}
            className="ds-form"
            aria-label="Préparer une restauration isolée"
            onSubmit={(event) => {
              event.preventDefault();
              if (!backup || !restoreProject || !restoreEnvironment) return;
              const form = new FormData(event.currentTarget);
              post("/recovery/restores/preparations", {
                projectId: restoreProject.id,
                sourceEnvironmentId: restoreEnvironment.id,
                backupId: backup.id,
                expectedProjectRevision: restoreProject.revision,
                expectedEnvironmentRevision: restoreEnvironment.revision,
                targetTime: new Date(String(form.get("targetTime"))).toISOString(),
                name: form.get("name"),
              });
            }}
          >
            <Field id="recovery-backup" label="Sauvegarde et archive vérifiées">
              <select
                id="recovery-backup"
                required
                value={backup?.id ?? ""}
                onChange={(event) => setBackupId(event.target.value)}
              >
                <option value="" disabled>
                  Choisir une sauvegarde
                </option>
                {backups.map((row) => (
                  <option key={row.id} value={row.id}>
                    {projects.find((p) => p.id === row.projectId)?.name} ·{" "}
                    {timestamp(row.createdAt)}
                  </option>
                ))}
              </select>
            </Field>
            <FieldGrid pairs>
              <Field
                id="recovery-environment-name"
                label="Nom du nouvel environnement"
                hint="Minuscules, chiffres et tirets."
              >
                <Input
                  id="recovery-environment-name"
                  name="name"
                  required
                  pattern="[a-z][a-z0-9-]+"
                  minLength={2}
                  maxLength={40}
                  placeholder="restauration-controle"
                />
              </Field>
              <Field id="recovery-target-time" label="Point de restauration (heure locale)">
                <Input
                  id="recovery-target-time"
                  name="targetTime"
                  type="datetime-local"
                  step="1"
                  required
                />
              </Field>
            </FieldGrid>
            <FormActions
              note={
                backup?.recoverableFrom && backup.recoverableTo
                  ? `Intervalle vérifié : ${timestamp(backup.recoverableFrom)} à ${timestamp(backup.recoverableTo)}. La source reste conservée ; aucun trafic applicatif n’est activé.`
                  : "Aucune sauvegarde avec intervalle d’archive récent et vérifié."
              }
            >
              <Button type="submit" disabled={disabled || !backup}>
                Préparer la restauration isolée
              </Button>
            </FormActions>
          </form>
        </Section>
      </div>
      <Section title="Préparations" count={overview.data.preparations.length}>
        {overview.data.preparations.length === 0 ? (
          <EmptyState
            title="Aucune préparation de récupération"
            description="Les préparations et les résultats physiques vérifiés sont conservés séparément."
          />
        ) : (
          <div className="environment-grid">
            {overview.data.preparations.map((preparation) => (
              <PreparationCard
                key={preparation.id}
                preparation={preparation}
                overview={overview.data}
                projects={projects}
                fresh={fresh}
                disabled={disabled}
                post={post}
              />
            ))}
          </div>
        )}
      </Section>
      {overview.data.backups.length > 0 && (
        <Section title="Résultats de sauvegarde" count={overview.data.backups.length}>
          <div className="environment-grid">
            {overview.data.backups.map((row) => (
              <BackupCard
                key={row.id}
                row={row}
                projects={projects}
                disabled={disabled}
                post={post}
              />
            ))}
          </div>
        </Section>
      )}
    </div>
  );
}
