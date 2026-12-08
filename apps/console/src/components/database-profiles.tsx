import type { AdmitDatabaseInput, DatabaseOverviewView, ProjectDTO } from "@godseye/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, timestamp } from "@/lib/api";
import { DatabaseProfileForm } from "./database-profile-form";
import { Disclosure, Section } from "./ds/layout";
import { EmptyState, Failure, Status } from "./shared";
import { Button } from "./ui/button";

type Preparation = DatabaseOverviewView["preparations"][number];

const ACTIONS = {
  provision: "Provisionner",
  suspend: "Suspendre la base",
  resume: "Reprendre la base",
} as const satisfies Partial<Record<AdmitDatabaseInput["intent"], string>>;

/** The one note a profile needs, most serious first; null when the card speaks for itself. */
function profileNote(
  current: boolean,
  state: string | undefined,
): { text: string; alert: boolean } | null {
  if (state === "unknown" || state === "quarantined")
    return {
      text: "Résultat incertain : capacité conservée, rapprochement requis dans les opérations. Aucun nouveau démarrage automatique.",
      alert: true,
    };
  if (state === "released")
    return {
      text: "Allocation libérée avant tout effet physique. Préparez un nouveau profil pour provisionner.",
      alert: false,
    };
  if (!current)
    return {
      text: "Ce profil est remplacé ou ses révisions ont changé. Préparez un profil actualisé avant toute nouvelle action.",
      alert: false,
    };
  return null;
}

function ProfileCard({
  preparation,
  projects,
  databases,
  busy,
  admit,
}: {
  preparation: Preparation;
  projects: ProjectDTO[];
  databases: DatabaseOverviewView;
  busy: boolean;
  admit: (intent: keyof typeof ACTIONS) => void;
}) {
  const project = projects.find((item) => item.id === preparation.projectId);
  const environment = project?.environments.find((item) => item.id === preparation.environmentId);
  const allocation = databases.allocations.find((item) => item.id === preparation.allocationId);
  const latest = databases.preparations.findLast(
    (item) => item.allocationId === preparation.allocationId,
  );
  const current =
    latest?.id === preparation.id &&
    project?.revision === preparation.expectedProjectRevision &&
    environment?.revision === preparation.expectedEnvironmentRevision;
  const disabled = databases.execution !== "qualified" || busy || !current;
  const intent: keyof typeof ACTIONS | null = !allocation
    ? "provision"
    : allocation.state === "ready"
      ? "suspend"
      : allocation.state === "suspended"
        ? "resume"
        : null;
  const note = profileNote(current, allocation?.state);
  const { profile } = preparation;
  return (
    <section
      className="panel environment-card profile-card"
      aria-label={`Profil ${project?.name ?? "Projet"} ${environment?.name ?? "environnement"}`}
    >
      <div className="environment-heading">
        <h3>
          {project?.name} · {environment?.name}
        </h3>
        <Status value={allocation?.state ?? "planned"} />
      </div>
      <dl>
        <div>
          <dt>Données</dt>
          <dd>{profile.dataGiB} GiB</dd>
        </div>
        <div>
          <dt>WAL</dt>
          <dd>{profile.walGiB} GiB</dd>
        </div>
        <div>
          <dt>Connexions</dt>
          <dd>{profile.maxConnections}</dd>
        </div>
      </dl>
      <p className="ds-note">
        <span>
          <span className="mono">{preparation.hash.slice(0, 12)}</span> · préparé le{" "}
          {timestamp(preparation.createdAt)} · révisions projet{" "}
          {preparation.expectedProjectRevision}, environnement{" "}
          {preparation.expectedEnvironmentRevision}
          {allocation &&
            ` · demandé : ${allocation.requestedState === "ready" ? "en service" : "suspendu"}, génération ${allocation.generation}`}
        </span>
      </p>
      {note && (
        <p className={note.alert ? "callout" : "ds-note"} role={note.alert ? "status" : undefined}>
          {note.text}
        </p>
      )}
      {intent && (
        <div className="inline-actions">
          <Button
            variant={intent === "provision" ? "default" : "outline"}
            disabled={disabled}
            onClick={() => admit(intent)}
          >
            {ACTIONS[intent]}
          </Button>
        </div>
      )}
    </section>
  );
}

/** Profils view of the data page: prepared profiles first, the preparation form folded below. */
export function DatabaseProfiles({
  projects,
  databases,
}: {
  projects: ProjectDTO[];
  databases: DatabaseOverviewView;
}) {
  const cache = useQueryClient();
  // Admissions need a recent passkey: a refusal opens the shell's confirmation sheet, then retries.
  const mutation = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) =>
      api(path, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "idempotency-key": crypto.randomUUID() },
      }),
    onSuccess: () => cache.invalidateQueries(),
  });
  const { preparations } = databases;
  return (
    <div className="section-gap">
      {mutation.isError && <Failure error={mutation.error} />}
      {mutation.isSuccess && (
        <p className="success-message" role="status">
          Demande enregistrée. L’état physique dépend des vérifications effectives.
        </p>
      )}
      <Section title="Profils préparés" count={preparations.length}>
        {preparations.length === 0 ? (
          <EmptyState
            title="Aucun profil PostgreSQL"
            description="Préparez un profil pour un projet et un environnement précis."
          />
        ) : (
          <div className="environment-grid">
            {preparations.map((preparation) => (
              <ProfileCard
                key={preparation.id}
                preparation={preparation}
                projects={projects}
                databases={databases}
                busy={mutation.isPending}
                admit={(intent) =>
                  mutation.mutate({
                    path: "/databases/admissions",
                    body: {
                      preparationId: preparation.id,
                      expectedHash: preparation.hash,
                      intent,
                    },
                  })
                }
              />
            ))}
          </div>
        )}
      </Section>
      <Disclosure label="Préparer un profil PostgreSQL" defaultOpen={preparations.length === 0}>
        <DatabaseProfileForm
          projects={projects}
          disabled={mutation.isPending}
          prepare={(body) => mutation.mutate({ path: "/databases/preparations", body })}
        />
      </Disclosure>
    </div>
  );
}
