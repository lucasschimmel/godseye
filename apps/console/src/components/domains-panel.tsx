import type { ProjectDomainListView, ProjectDomainView, ProjectView } from "@godseye/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, resource, timestamp } from "@/lib/api";
import { environmentLabel, ordinaryEnvironment } from "@/lib/environment-labels";
import { Disclosure, Field, FieldGrid, FormActions, Row, Rows, Section } from "./ds/layout";
import { EmptyState, Failure, Loading, statusTone } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const stateLabels: Record<ProjectDomainView["state"], string> = {
  pending_verification: "Vérification en attente",
  verified: "Vérifié, route non appliquée",
  active: "Actif",
  failed: "Échec de vérification",
  removed: "Retiré",
};
const methodLabels: Record<ProjectDomainView["method"], string> = {
  dns: "preuve par CNAME ou A",
  txt: "preuve par TXT",
};
const post = (path: string, body: unknown) =>
  api<ProjectDomainView>(path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "idempotency-key": crypto.randomUUID() },
  });

function DomainState({ state }: { state: ProjectDomainView["state"] }) {
  const tone = statusTone(state === "verified" ? "pending_verification" : state);
  return (
    <span className={`pill-status ${tone}`}>
      <span className={`dot ${tone}`} aria-hidden="true" />
      {stateLabels[state]}
    </span>
  );
}

/** One DNS record to publish, laid out as type, name and value so it can be copied field by field. */
function DnsRecord({ type, name, value }: { type: string; name: string; value: string }) {
  return (
    <div className="ds-record">
      <span>{type}</span>
      <span className="mono">{name}</span>
      <span className="mono">{value}</span>
    </div>
  );
}

/** Custom domains per environment: DNS ownership is verified before anything is served. */
/** `readOnly` (member accounts): the list and DNS targets without verify/remove/add controls. */
export function DomainsPanel({
  project,
  readOnly = false,
}: {
  project: ProjectView;
  readOnly?: boolean;
}) {
  const view = useQuery(
    resource<ProjectDomainListView>(`domains-${project.id}`, `/projects/${project.id}/domains`),
  );
  const cache = useQueryClient();
  const environments = project.environments.filter(ordinaryEnvironment);
  const [hostname, setHostname] = useState("");
  const [environmentId, setEnvironmentId] = useState(environments[0]?.id ?? "");
  const [method, setMethod] = useState<"dns" | "txt">("dns");
  // A sensitive action refused for a stale session opens the shell's passkey sheet, then retries.
  const mutation = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) => post(path, body),
    onSuccess: () => cache.invalidateQueries(),
  });
  if (view.isPending) return <Loading />;
  if (view.isError) return <Failure error={view.error} retry={() => void view.refetch()} />;
  const { domains, limit, target } = view.data;
  const base = `/projects/${project.id}/domains`;
  const full = domains.length >= limit;
  const envName = (id: string) =>
    environmentLabel(
      project.environments.find((item) => item.id === id) ?? { kind: "development", name: id },
    );
  return (
    <div className="section-gap">
      <Section
        label="Domaines personnalisés"
        title="Domaines personnalisés"
        actions={
          <span className="faint small mono">
            {domains.length} / {limit}
          </span>
        }
        description="Un domaine s’ajoute à l’adresse de l’environnement. Il n’est servi qu’après vérification DNS ; le certificat n’est demandé qu’à ce moment-là."
      >
        {mutation.isError && <Failure error={mutation.error} />}
        {domains.length === 0 ? (
          <EmptyState
            title="Aucun domaine personnalisé"
            description={
              target
                ? "Ajoutez un nom ci-dessous pour servir l’application sur votre propre domaine."
                : "Les domaines personnalisés ne sont pas configurés sur ce serveur."
            }
          />
        ) : (
          <Rows label="Domaines">
            {domains.map((domain) => (
              <Row
                key={domain.id}
                title={
                  <>
                    <span className="mono">{domain.hostname}</span>
                    <DomainState state={domain.state} />
                  </>
                }
                meta={
                  <>
                    {envName(domain.environmentId)} · {methodLabels[domain.method]}
                    {domain.apex && " · domaine racine"}
                    {domain.lastCheckedAt && ` · contrôlé le ${timestamp(domain.lastCheckedAt)}`}
                  </>
                }
                aside={
                  readOnly ? undefined : (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={mutation.isPending}
                        onClick={() =>
                          mutation.mutate({
                            path: `${base}/${domain.id}/verify`,
                            body: { expectedRevision: domain.revision },
                          })
                        }
                      >
                        Vérifier maintenant
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={mutation.isPending}
                        onClick={() =>
                          mutation.mutate({
                            path: `${base}/${domain.id}/remove`,
                            body: { expectedRevision: domain.revision },
                          })
                        }
                      >
                        Retirer
                      </Button>
                    </>
                  )
                }
              >
                {domain.failure && (
                  <p className="callout danger" role="alert">
                    {domain.failure.message}
                  </p>
                )}
                {domain.challenge && domain.state !== "active" && (
                  <DnsRecord
                    type="TXT"
                    name={domain.challenge.name}
                    value={domain.challenge.value}
                  />
                )}
              </Row>
            ))}
          </Rows>
        )}
      </Section>
      {target ? (
        <Section
          title="Où pointer le nom"
          description="Publiez l’un de ces enregistrements chez votre fournisseur DNS, puis lancez la vérification."
        >
          <div className="ds-records">
            <DnsRecord type="CNAME" name="sous-domaine (app.exemple.fr)" value={target.cname} />
            <DnsRecord type="A" name="domaine racine (exemple.fr)" value={target.ipv4.join(", ")} />
          </div>
        </Section>
      ) : (
        <p className="callout">
          <span>
            <b>Domaines non configurés sur ce serveur.</b>
            <br />
            Aucune cible publique n’est déclarée : aucun domaine ne peut être ajouté.
          </span>
        </p>
      )}
      {target && !readOnly && (
        <Disclosure label="Ajouter un domaine" defaultOpen={domains.length === 0}>
          <form
            className="ds-form"
            aria-label="Ajouter un domaine"
            onSubmit={(event) => {
              event.preventDefault();
              mutation.mutate(
                { path: base, body: { environmentId, hostname, method } },
                { onSuccess: () => setHostname("") },
              );
            }}
          >
            <FieldGrid pairs>
              <Field id="domain-hostname" label="Nom de domaine">
                <Input
                  id="domain-hostname"
                  value={hostname}
                  placeholder="app.exemple.fr"
                  onChange={(event) => setHostname(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
              <Field id="domain-environment" label="Environnement">
                <select
                  id="domain-environment"
                  value={environmentId}
                  onChange={(event) => setEnvironmentId(event.target.value)}
                >
                  {environments.map((environment) => (
                    <option key={environment.id} value={environment.id}>
                      {environmentLabel(environment)}
                    </option>
                  ))}
                </select>
              </Field>
            </FieldGrid>
            <fieldset className="ds-choices">
              <legend>Preuve de propriété</legend>
              <label className="ds-choice">
                <input
                  type="radio"
                  name="domain-method"
                  checked={method === "dns"}
                  onChange={() => setMethod("dns")}
                />
                <strong>CNAME ou A vers la plateforme</strong>
                <small>Le nom pointe déjà vers la cible ci-dessus. Le plus simple.</small>
              </label>
              <label className="ds-choice">
                <input
                  type="radio"
                  name="domain-method"
                  checked={method === "txt"}
                  onChange={() => setMethod("txt")}
                />
                <strong>Enregistrement TXT de défi</strong>
                <small>Prouve la propriété avant de basculer le trafic.</small>
              </label>
            </fieldset>
            <FormActions
              note={
                full
                  ? `Limite de ${limit} domaines atteinte pour ce projet.`
                  : "Votre clé d’accès vous sera demandée si la dernière confirmation est trop ancienne."
              }
            >
              <Button type="submit" disabled={mutation.isPending || hostname.trim() === "" || full}>
                Ajouter le domaine
              </Button>
            </FormActions>
          </form>
        </Disclosure>
      )}
    </div>
  );
}
