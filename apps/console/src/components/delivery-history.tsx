import type { CiRunView, DeliveryOverviewView, ProjectDTO } from "@godseye/contracts";
import type { ReactNode } from "react";
import { timestamp } from "@/lib/api";
import { AdmitControl, MigrationNote, ScanNote, UsageNote } from "./delivery-evidence";
import { Row, Rows, Section } from "./ds/layout";
import { EmptyState } from "./shared";
import { Button } from "./ui/button";

const labels: Record<string, string> = {
  reserved: "Réservé",
  building: "Construction",
  built: "Artefact vérifié",
  staged: "Préparé",
  active: "Actif vérifié",
  retired: "Retiré",
  released: "Libéré sans effet",
  unknown: "Résultat incertain",
  quarantined: "En quarantaine",
  prepared: "Cellule préparée",
  "cleanup-required": "Arrêt requis",
};
const intents: Record<string, string> = {
  build: "Construction",
  release: "Déploiement",
  rollback: "Retour d’image",
  cleanup: "Arrêt de preview",
};
/** Pill tone per delivery state: plain when observed, dashed when declared or uncertain. */
const tones: Record<string, string> = {
  active: "ok",
  built: "ok",
  retired: "decl",
  released: "decl",
  unknown: "unk",
  quarantined: "danger",
  "cleanup-required": "warn",
};
function StatePill({ state, label }: { state: string; label: string }) {
  return (
    <span className={`pill-status ${tones[state] ?? "decl"}`}>
      <span className={`dot ${tones[state] ?? "decl"}`} aria-hidden="true" />
      {label}
    </span>
  );
}
function safePreviewUrl(value: string | null) {
  if (!value || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
}
type Policy = DeliveryOverviewView["policies"][number];
function policyState(policy: Policy) {
  if (policy.revokedAt) return { state: "retired", label: "Révoquée" };
  if (Date.parse(policy.expiresAt) <= Date.now()) return { state: "unknown", label: "Expirée" };
  return {
    state: "active",
    label: policy.autoDeploy ? "Automatique sous contrôles" : "Validation manuelle",
  };
}

export function DeliveryHistory({
  overview,
  projects,
  ciRuns,
  disabled,
  sourceAvailable,
  executionAvailable,
  post,
  policyForm,
  now = Date.now(),
}: {
  overview: DeliveryOverviewView;
  projects: ProjectDTO[];
  ciRuns: CiRunView[];
  disabled: boolean;
  sourceAvailable: boolean;
  executionAvailable: boolean;
  post: (path: string, body: unknown) => void | Promise<void>;
  /** Creation form, shown under the policy list. */
  policyForm?: ReactNode;
  now?: number;
}) {
  const projectName = (id: string) => projects.find((row) => row.id === id)?.name ?? "Projet";
  return (
    <>
      <Section
        title="Politiques enregistrées"
        count={overview.policies.length}
        description="Une politique borne le dépôt, la branche et les ressources. L’association GitHub seule n’autorise aucun déploiement."
      >
        {!overview.policies.length ? (
          <EmptyState
            title="Aucune politique de livraison"
            description="Enregistrez une autorité bornée pour un projet et un environnement."
          />
        ) : (
          <Rows label="Politiques de livraison">
            {overview.policies.map((policy) => {
              const state = policyState(policy);
              return (
                <Row
                  key={policy.id}
                  title={
                    <>
                      {projectName(policy.projectId)}
                      <StatePill state={state.state} label={state.label} />
                    </>
                  }
                  meta={
                    <>
                      <span className="mono">
                        {policy.repository.fullName} · {policy.repository.branch}
                      </span>{" "}
                      · {policy.recipe.kind === "node" ? "Back-end Node.js" : "Site statique"} ·
                      jusqu’au {timestamp(policy.expiresAt)}
                    </>
                  }
                  aside={
                    <>
                      <Button
                        variant="outline"
                        disabled={disabled || !sourceAvailable || !!policy.revokedAt}
                        onClick={() => post("/delivery/synchronize", { policyId: policy.id })}
                      >
                        Synchroniser GitHub
                      </Button>
                      <Button
                        variant="outline"
                        disabled={disabled || !!policy.revokedAt}
                        onClick={() =>
                          post(`/delivery/policies/${policy.id}/revoke`, {
                            expectedRevision: policy.revision,
                          })
                        }
                      >
                        Révoquer
                      </Button>
                    </>
                  }
                />
              );
            })}
          </Rows>
        )}
        {policyForm}
      </Section>
      <Section
        title="Livraisons préparées"
        count={overview.preparations.length}
        description="Les événements signés sont revérifiés auprès de GitHub avant toute sélection de code."
      >
        {!overview.preparations.length ? (
          <EmptyState
            title="Aucune livraison préparée"
            description="Aucun SHA ni résultat de contrôle ne peut être saisi comme preuve."
          />
        ) : (
          <Rows label="Livraisons préparées">
            {overview.preparations.map((row) => {
              const run = overview.deployments.find((item) => item.preparationId === row.id);
              const artifact = overview.artifacts.find((item) => item.preparationId === row.id);
              const rollbackPolicy = overview.policies.find(
                (policy) =>
                  policy.projectId === row.projectId &&
                  !policy.revokedAt &&
                  Date.parse(policy.expiresAt) > now &&
                  (policy.environmentId === row.environmentId ||
                    overview.previews.some(
                      (preview) =>
                        preview.policyId === policy.id &&
                        preview.environmentId === row.environmentId,
                    )),
              );
              const preview = overview.previews.find(
                (item) => item.environmentId === row.environmentId,
              );
              const rollbackSource = ciRuns.find(
                (ci) =>
                  ci.projectId === row.projectId &&
                  ci.eventAction !== "closed" &&
                  (preview
                    ? ci.trigger === "pull_request" &&
                      ci.pullRequestNumber === preview.pullRequestNumber
                    : ci.branch === rollbackPolicy?.repository.branch && ci.trigger === "push"),
              );
              return (
                <Row
                  key={row.id}
                  title={
                    <>
                      {projectName(row.projectId)} · {intents[row.intent]}
                      {run ? (
                        <StatePill state={run.state} label={labels[run.state] ?? run.state} />
                      ) : (
                        <StatePill state="prepared" label="Préparée, aucun effet exécuté" />
                      )}
                    </>
                  }
                  meta={
                    <span className="mono">
                      {row.commitSha.slice(0, 12)} · {row.hash.slice(0, 12)}
                    </span>
                  }
                  aside={
                    <>
                      {!run && (
                        <AdmitControl
                          preparation={row}
                          post={post}
                          disabled={
                            disabled ||
                            (row.intent !== "cleanup" && !sourceAvailable) ||
                            !executionAvailable
                          }
                        />
                      )}
                      {artifact && run?.state === "built" && (
                        <Button
                          variant="outline"
                          disabled={disabled || !sourceAvailable}
                          onClick={() =>
                            post("/delivery/preparations", {
                              policyId: row.policyId,
                              ciRunId: row.ciRunId,
                              intent: "release",
                              artifactId: artifact.id,
                            })
                          }
                        >
                          Préparer le déploiement
                        </Button>
                      )}
                      {run?.state === "unknown" && (
                        <Button
                          variant="outline"
                          disabled={disabled || !executionAvailable}
                          onClick={() => post(`/foundation/runs/${run.runId}/reconcile`, {})}
                        >
                          Réconcilier sans relancer
                        </Button>
                      )}
                      {run?.state === "retired" && row.intent !== "cleanup" && run.artifactId && (
                        <Button
                          variant="outline"
                          title={
                            overview.rollbackBlocked.includes(run.id)
                              ? "Retour d’image exclu : une migration ultérieure n’est pas rétrocompatible. Une restauration de données reste une opération distincte."
                              : undefined
                          }
                          disabled={
                            disabled ||
                            !sourceAvailable ||
                            !rollbackPolicy ||
                            !rollbackSource ||
                            overview.rollbackBlocked.includes(run.id)
                          }
                          onClick={() =>
                            post("/delivery/preparations", {
                              policyId: rollbackPolicy?.id,
                              ciRunId: rollbackSource?.id,
                              intent: "rollback",
                              deploymentId: run.id,
                            })
                          }
                        >
                          Préparer un retour d’image
                        </Button>
                      )}
                    </>
                  }
                >
                  <MigrationNote preparation={row} />
                  {artifact && <ScanNote artifact={artifact} />}
                  <UsageNote usage={overview.usage.find((item) => item.runId === run?.runId)} />
                  {run?.reason && (
                    <p role="status">
                      Contrôle bloquant : <span className="mono">{run.reason}</span>
                    </p>
                  )}
                </Row>
              );
            })}
          </Rows>
        )}
      </Section>
      <Section
        title="Previews isolées"
        count={overview.previews.length}
        description="Fermeture vérifiée d’une pull request ou TTL : arrêt et retrait de la route. Les données persistantes et l’historique restent conservés ; aucune purge de base."
        actions={
          <Button
            variant="outline"
            disabled={disabled}
            onClick={() => post("/delivery/cleanup", {})}
          >
            Préparer l’arrêt des previews expirées
          </Button>
        }
      >
        {!overview.previews.length ? (
          <EmptyState
            title="Aucune preview"
            description="Une pull request du même dépôt peut recevoir une cellule vide distincte, bornée en durée et en ressources. Les forks ne sont pas exécutés."
          />
        ) : (
          <Rows label="Previews">
            {overview.previews.map((preview) => {
              const expired = Date.parse(preview.expiresAt) <= now && preview.state !== "retired";
              const live =
                preview.state === "active" &&
                preview.url &&
                safePreviewUrl(preview.url) &&
                Date.parse(preview.expiresAt) > now;
              return (
                <Row
                  key={preview.id}
                  title={
                    <>
                      {projectName(preview.projectId)} · PR #{preview.pullRequestNumber}
                      <StatePill
                        state={expired ? "cleanup-required" : preview.state}
                        label={
                          expired
                            ? "Expirée · arrêt physique à vérifier"
                            : (labels[preview.state] ?? preview.state)
                        }
                      />
                    </>
                  }
                  meta={`Données synthétiques uniquement · expiration ${timestamp(preview.expiresAt)}`}
                  aside={
                    live && preview.url ? (
                      <a className="link" href={preview.url} target="_blank" rel="noreferrer">
                        Ouvrir la preview vérifiée
                      </a>
                    ) : (
                      <span className="ds-row-meta">Aucune URL active vérifiée.</span>
                    )
                  }
                >
                  {overview.usage
                    .filter((item) => item.environmentId === preview.environmentId)
                    .map((item) => (
                      <UsageNote key={item.runId} usage={item} />
                    ))}
                </Row>
              );
            })}
          </Rows>
        )}
      </Section>
    </>
  );
}
