import type { AccessOverviewView, ProjectDTO } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { providerLabels, purposeLabels, states } from "@/components/access-labels";
import {
  Disclosure,
  Field,
  FieldGrid,
  FormActions,
  Note,
  Row,
  Rows,
  Section,
} from "@/components/ds/layout";
import { EmptyState, Failure, Loading, SubHeading } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, isStepUpRequired, resource, timestamp } from "@/lib/api";
import { environmentLabel, ordinaryEnvironment } from "@/lib/environment-labels";
import {
  type BindingState,
  bindingLabels,
  bindingRows,
  IMPORT_EXPLANATION,
  providerActionBlock,
  providerExplanations,
} from "@/lib/secrets-bindings";
import { withStepUp } from "@/lib/step-up";
import { useDeployment } from "@/lib/use-deployment";
import { ServiceIdentityCard, StatePill, stateTone, type Tone } from "./service-identity";

const bindingTones: Record<BindingState, Tone> = {
  "no-identity": "decl",
  revoked: "danger",
  "no-slot": "decl",
  empty: "decl",
  staged: "warn",
  active: "ok",
  unknown: "unk",
};

async function post(path: string, body: unknown) {
  await api(path, {
    method: "POST",
    headers: { "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify(body),
  });
}

/**
 * Service secrets and identities. Every write asks the server; a refused write for a stale passkey
 * opens the shell's confirmation sheet and runs once more (withStepUp), so nothing is pre-disabled.
 */
export function AccessManagement() {
  const deployment = useDeployment();
  const access = useQuery(resource<AccessOverviewView>("access", "/access"));
  const projects = useQuery(resource<ProjectDTO[]>("projects", "/projects"));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Error | null>(null);
  const [message, setMessage] = useState("");
  async function action(title: string, work: () => Promise<void>) {
    setBusy(true);
    setFailure(null);
    setMessage("");
    try {
      await withStepUp(title, work);
      await access.refetch();
    } catch (error) {
      if (!isStepUpRequired(error))
        setFailure(error instanceof Error ? error : new Error("L’action n’a pas abouti."));
    } finally {
      setBusy(false);
    }
  }
  const heading = (
    <SubHeading
      eyebrow="ACCÈS DES SERVICES"
      title="Secrets et identités de service"
      description="Un accès par projet, environnement et usage. Les valeurs restent dans le circuit privé."
    />
  );
  if (access.isPending)
    return (
      <>
        {heading}
        <Loading />
      </>
    );
  if (access.isError)
    return (
      <>
        {heading}
        <Failure error={access.error} retry={() => void access.refetch()} />
      </>
    );
  const data = access.data;
  const bindings = projects.data ? bindingRows(projects.data, data) : [];
  const vaultBlock = providerActionBlock(data.provider.state);
  return (
    <div className="section-gap">
      {heading}
      {failure && <Failure error={failure} />}
      {message && (
        <p role="status" className="success-message">
          {message}
        </p>
      )}
      <Section
        label="Coffre OpenBao"
        title={providerLabels[data.provider.state]}
        description={providerExplanations[data.provider.state]}
        actions={
          <>
            <StatePill tone={data.provider.state === "ready" ? "ok" : "unk"}>
              {data.provider.state === "ready" ? "Accès possibles" : "Accès bloqués"}
            </StatePill>
            <Button
              variant="outline"
              size="sm"
              disabled={busy || access.isFetching}
              onClick={() => void access.refetch()}
            >
              <RefreshCw size={14} /> Actualiser
            </Button>
          </>
        }
      >
        <Note>
          {IMPORT_EXPLANATION.where}{" "}
          {deployment.isLocal
            ? "Ici, c’est le terminal local privé."
            : "Avec le serveur, c’est une session SSH via WireGuard depuis votre poste."}
        </Note>
        <Note>{IMPORT_EXPLANATION.why}</Note>
      </Section>

      <Section
        title="Liaisons OpenBao par environnement"
        count={bindings.length}
        description="Noms, versions et dates uniquement, jamais de valeur."
      >
        {bindings.length === 0 ? (
          <EmptyState
            title="Aucun environnement"
            description="Créez un projet pour lier ses environnements au coffre."
          />
        ) : (
          <Rows label="Liaisons par environnement">
            {bindings.map((row) => (
              <Row
                key={`${row.projectId}-${row.environmentId}`}
                title={`${row.projectName} · ${row.environmentName}`}
                meta={
                  row.lastOperationAt
                    ? `Dernier import ou transition : ${timestamp(row.lastOperationAt)}`
                    : "Aucun import ni transition enregistré"
                }
                aside={
                  <StatePill tone={bindingTones[row.state]}>{bindingLabels[row.state]}</StatePill>
                }
              />
            ))}
          </Rows>
        )}
      </Section>

      <Section
        title="Identités de service"
        count={data.identities.length}
        description="L’application, les migrations, les déploiements et les sauvegardes utilisent des identités distinctes."
      >
        {data.identities.length === 0 ? (
          <EmptyState
            title="Aucune identité de service"
            description="Créez un accès dédié à un projet, un environnement et un usage."
          />
        ) : (
          <div className="identity-list">
            {data.identities.map((identity) => (
              <ServiceIdentityCard
                key={identity.id}
                identity={identity}
                slots={data.slots.filter((slot) => slot.identityId === identity.id)}
                adapters={data.adapters}
                vaultBlock={vaultBlock}
                busy={busy}
                onRevoke={() =>
                  void action("Révoquer l’identité", async () => {
                    await post(`/access/identities/${identity.id}/revoke`, {
                      expectedRevision: identity.revision,
                    });
                    setMessage(
                      "L’accès au broker est révoqué. Vérifiez séparément les accès déjà remis au service.",
                    );
                  })
                }
                onCreateSlot={(name, reset) =>
                  void action("Créer l’emplacement", async () => {
                    await post("/access/slots", { identityId: identity.id, name });
                    reset();
                    setMessage("L’emplacement a été créé.");
                  })
                }
                onActivate={(slot, adapterId) =>
                  void action("Activer la valeur candidate", async () => {
                    await post(`/access/slots/${slot.id}/activate`, {
                      adapterId,
                      expectedRevision: slot.revision,
                    });
                  })
                }
              />
            ))}
          </div>
        )}
      </Section>

      <Disclosure label="Créer une identité de service" defaultOpen={data.identities.length === 0}>
        <IdentityForm
          projects={projects.data ?? []}
          busy={busy}
          onCreate={(body) =>
            void action("Créer l’identité", async () => {
              await post("/access/identities", body);
              setMessage("L’identité de service a été créée.");
            })
          }
        />
      </Disclosure>

      <Section
        title="Imports et rotations"
        count={data.operations.length}
        description="Les résultats incertains restent visibles jusqu’à leur réconciliation."
      >
        {data.operations.length === 0 ? (
          <EmptyState
            title="Aucun import ni rotation"
            description="Les imports se font depuis votre poste ; ils apparaîtront ici."
          />
        ) : (
          <Rows label="Imports et rotations">
            {data.operations.map((operation) => {
              const open = ["pending", "unknown"].includes(operation.state);
              return (
                <Row
                  key={operation.id}
                  title={
                    <>
                      <span>
                        {operation.kind === "stage"
                          ? "Préparation du candidat"
                          : "Transition du service"}
                      </span>
                      <StatePill tone={stateTone(operation.state)}>
                        {states[operation.state] ?? ""}
                      </StatePill>
                    </>
                  }
                  meta={
                    <>
                      Candidat {operation.candidateVersion} ·{" "}
                      <span className="mono">{operation.id}</span>
                    </>
                  }
                  aside={
                    open && vaultBlock ? (
                      <span className="ds-row-meta">{vaultBlock}</span>
                    ) : open ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void action("Réconcilier l’opération", async () => {
                            await post(`/access/operations/${operation.id}/reconcile`, {});
                          })
                        }
                      >
                        Réconcilier
                      </Button>
                    ) : null
                  }
                />
              );
            })}
          </Rows>
        )}
      </Section>
      <Note>
        Une rotation exige un adaptateur qualifié qui confirme la transition du service et la
        révocation de l’ancien accès.
      </Note>
    </div>
  );
}

interface IdentityBody {
  projectId: string;
  environmentId: string;
  name: string;
  purpose: string;
  workerId?: string;
}

function IdentityForm({
  projects,
  busy,
  onCreate,
}: {
  projects: ProjectDTO[];
  busy: boolean;
  onCreate: (body: IdentityBody) => void;
}) {
  const [projectId, setProjectId] = useState("");
  const [environmentId, setEnvironmentId] = useState("");
  const [purpose, setPurpose] = useState("runtime");
  const project = projects.find((item) => item.id === projectId) ?? projects[0];
  const environments = project?.environments.filter(ordinaryEnvironment) ?? [];
  const environment = environments.find((item) => item.id === environmentId) ?? environments[0];
  return (
    <form
      className="ds-form"
      aria-label="Créer une identité de service"
      onSubmit={(event) => {
        event.preventDefault();
        if (!project || !environment) return;
        const data = new FormData(event.currentTarget);
        onCreate({
          projectId: project.id,
          environmentId: environment.id,
          name: String(data.get("name") ?? ""),
          purpose,
          ...(purpose === "runtime" ? {} : { workerId: String(data.get("worker") ?? "") }),
        });
      }}
    >
      <FieldGrid pairs>
        <Field id="access-project" label="Projet">
          <select
            id="access-project"
            required
            value={project?.id ?? ""}
            onChange={(event) => {
              setProjectId(event.target.value);
              setEnvironmentId("");
            }}
          >
            {!project && <option value="">Créez d’abord un projet</option>}
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </Field>
        <Field id="access-environment" label="Environnement">
          <select
            id="access-environment"
            key={project?.id}
            required
            value={environment?.id ?? ""}
            onChange={(event) => setEnvironmentId(event.target.value)}
          >
            {!environment && <option value="">Aucun environnement ordinaire disponible</option>}
            {environments.map((item) => (
              <option key={item.id} value={item.id}>
                {environmentLabel(item)}
              </option>
            ))}
          </select>
        </Field>
        <Field id="access-name" label="Nom de l’identité">
          <Input id="access-name" name="name" required maxLength={80} autoComplete="off" />
        </Field>
        <Field id="access-purpose" label="Usage">
          <select
            id="access-purpose"
            value={purpose}
            onChange={(event) => setPurpose(event.target.value)}
          >
            {Object.entries(purposeLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        {purpose !== "runtime" && (
          <Field
            id="access-worker"
            label="Worker autorisé"
            hint="Les accès de tâche exigent ce worker et un mandat d’exécution encore valide."
            wide
          >
            <Input id="access-worker" name="worker" required maxLength={128} autoComplete="off" />
          </Field>
        )}
      </FieldGrid>
      <FormActions note="Votre clé d’accès sera demandée si la dernière confirmation date de plus de cinq minutes.">
        <Button disabled={busy || !project || !environment} type="submit">
          Créer l’identité
        </Button>
      </FormActions>
    </form>
  );
}
