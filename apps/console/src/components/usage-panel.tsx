import {
  type ProjectDTO,
  USAGE_CATEGORIES,
  type UsageOverviewView,
  type UsageResourcesView,
  type UsageSummaryView,
} from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { resource, timestamp } from "@/lib/api";
import { withStepUp } from "@/lib/step-up";
import { AGENT_SUBSCRIPTION_INCLUDED, type AgentPost } from "./agents-labels";
import { Note, Row, Rows, Section } from "./ds/layout";
import { EmptyState, Failure, Loading } from "./shared";
import { TelemetryFilters } from "./telemetry-filters";
import { micros, queryString, useTelemetryMutation } from "./telemetry-shared";
import { Button } from "./ui/button";
import { BudgetForm, InvoiceForm, PriceForm } from "./usage-forms";
import { PriceCatalogForm } from "./usage-price-catalog";

export function UsageTotals({ summary }: { summary: UsageSummaryView }) {
  return (
    <>
      <dl className="telemetry-totals">
        {(
          [
            ["Estimation tarifaire", summary.estimatedMicros],
            ["Rapporté par le fournisseur", summary.providerReportedMicros],
            ["Factures importées", summary.invoiceMicros],
            ["Charge conservatrice", summary.conservativeChargedMicros],
            ["Réservations", summary.reservedMicros],
          ] as const
        ).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{micros(value)}</dd>
          </div>
        ))}
      </dl>
      <p className="muted">
        Complétude : {summary.completeness} · {summary.attemptCount} tentatives ·{" "}
        {summary.pendingCount} en attente · {summary.unknownCount} inconnues ·{" "}
        {summary.legacyRunCount} anciennes exécutions. Facturation administrateur non configurée.
      </p>
    </>
  );
}

const pressureTone: Record<string, string> = {
  available: "ok",
  exhausted: "warn",
  overcommitted: "danger",
};
const pressureLabels: Record<string, string> = {
  available: "Disponible",
  exhausted: "Épuisé",
  overcommitted: "Dépassé",
};

type Attempt = UsageOverviewView["attempts"][number];
function AttemptDetails({ attempt: a }: { attempt: Attempt }) {
  const rows: [string, string][] = [
    ["Tentative", a.id],
    ["Exécution / tâche", `${a.runId} / ${a.taskId ?? "—"}`],
    ["Projet / environnement", `${a.projectId} / ${a.environmentId}`],
    ["Profil / runner / skill", `${a.profileId ?? "—"} / ${a.runner ?? "—"} / ${a.skillId ?? "—"}`],
    ["Ascendance", `${a.relation} · séquence ${a.sequence} · parent ${a.parentSequence ?? "—"}`],
    ["Preuve", `${a.evidence} · ${timestamp(a.intentAt)}`],
    ...USAGE_CATEGORIES.map((k): [string, string] => [
      k,
      String(a.outcome?.categories[k] ?? "Inconnu"),
    ]),
    [
      "Totaux bruts input / output",
      `${a.outcome?.reportedTotals?.input ?? "Inconnu"} / ${a.outcome?.reportedTotals?.output ?? "Inconnu"}`,
    ],
    [
      "Résultat / flux / TTL cache",
      `${a.outcome?.state ?? "En attente"} / ${a.outcome ? String(a.outcome.streamed) : "Inconnu"} / ${a.outcome?.cacheWriteTtl ?? "Inconnu"}`,
    ],
    ["Requête fournisseur", a.outcome?.providerRequestId ?? "Inconnue"],
    ["Coût rapporté fournisseur", micros(a.outcome?.providerReportedMicros ?? null)],
    [
      "Révision tarifaire",
      a.priceId ?? (a.billing === "subscription" ? "Abonnement ChatGPT (sans tarif)" : "Inconnue"),
    ],
  ];
  return (
    <dl className="telemetry-totals">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function UsagePanel() {
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [cursor, setCursor] = useState("");
  const query = queryString({ ...filters, cursor });
  const overview = useQuery(resource<UsageOverviewView>(`usage:${query}`, `/usage?${query}`));
  const resources = useQuery(resource<UsageResourcesView>("usage-resources", "/usage/resources"));
  const projects = useQuery(resource<ProjectDTO[]>("projects", "/projects"));
  const mutation = useTelemetryMutation();
  // Budget expansions, prices and invoices need a recent passkey: the sheet opens on refusal and
  // the same request is sent once more, so the form reports the final outcome.
  const post: AgentPost = (path, body, method) =>
    withStepUp("Confirmer cette modification des coûts", () => mutation.post(path, body, method));
  const filterPanel = (
    <Section
      title="Périmètre et période"
      actions={
        <Button variant="outline" onClick={() => void overview.refetch()}>
          <RefreshCw size={15} />
          Actualiser la consommation
        </Button>
      }
    >
      {projects.data ? (
        <TelemetryFilters
          key={JSON.stringify(filters)}
          projects={projects.data}
          values={filters}
          usage
          change={(next) => {
            setFilters(next);
            setCursor("");
          }}
        />
      ) : projects.isError ? (
        <Failure error={projects.error} />
      ) : (
        <Loading />
      )}
    </Section>
  );
  if (!overview.data)
    return (
      <div className="section-gap">
        {filterPanel}
        {overview.isError ? (
          <Failure error={overview.error} retry={() => void overview.refetch()} />
        ) : (
          <Loading />
        )}
      </div>
    );
  const data = overview.data;
  const disabled = mutation.isPending || overview.isError || projects.isError;
  return (
    <div className="section-gap">
      {filterPanel}
      {overview.isError && <Failure error={overview.error} retry={() => void overview.refetch()} />}
      <Section
        title="Coûts distincts · USD exacts"
        description="Les totaux portent sur tout le périmètre filtré, pas seulement la page affichée."
      >
        <UsageTotals summary={data.summary} />
        <Note>Instantané : {timestamp(data.page.snapshotAt)}.</Note>
        {(data.truncated || data.page.historyTruncated) && (
          <p role="status">
            Historique tronqué ; les données conservées ne représentent pas nécessairement toute la
            période.
            {data.page.retainedSince && ` Conservées depuis ${timestamp(data.page.retainedSince)}.`}
          </p>
        )}
      </Section>
      <Section
        title="Tentatives"
        count={data.page.total}
        description="Catégories exclusives : input hors cache, output hors raisonnement. Les totaux bruts du fournisseur sont affichés à part."
      >
        {!data.attempts.length ? (
          <EmptyState
            title="Aucune tentative dans ce périmètre"
            description="Changez les filtres ou attendez une exécution comptabilisée."
          />
        ) : (
          <div className="telemetry-records">
            {data.attempts.map((a) => (
              <details className="telemetry-record" key={a.id}>
                <summary>
                  {a.provider} · {a.model} · {a.completeness} ·{" "}
                  {a.billing === "subscription"
                    ? AGENT_SUBSCRIPTION_INCLUDED
                    : micros(a.estimatedMicros)}
                </summary>
                <AttemptDetails attempt={a} />
                <Button
                  variant="outline"
                  onClick={() => {
                    setFilters({
                      projectId: a.projectId,
                      environmentId: a.environmentId,
                      runId: a.runId,
                    });
                    setCursor("");
                  }}
                >
                  Filtrer cette exécution
                </Button>
              </details>
            ))}
          </div>
        )}
        <div className="inline-actions">
          <Button variant="outline" disabled={!cursor} onClick={() => setCursor("")}>
            Première page
          </Button>
          <Button
            variant="outline"
            disabled={!data.page.nextCursor}
            onClick={() => setCursor(data.page.nextCursor ?? "")}
          >
            Page suivante des tentatives
          </Button>
        </div>
      </Section>
      <Section
        title="Budgets et pression"
        count={data.budgets.length}
        description="Montants en micro-dollars entiers. Réduire ou étendre conserve les obligations existantes ; une extension demande votre clé d’accès."
      >
        {!data.budgets.length ? (
          <p className="ds-empty-line">Aucun budget dans ce périmètre.</p>
        ) : (
          <Rows label="Budgets">
            {data.budgets.map((b) => (
              <Row
                key={b.id}
                title={
                  <>
                    <span>
                      {b.scope} · {b.scopeId}
                    </span>
                    <span className={`pill-status ${pressureTone[b.pressure] ?? "decl"}`}>
                      <span
                        className={`dot ${pressureTone[b.pressure] ?? "decl"}`}
                        aria-hidden="true"
                      />
                      {pressureLabels[b.pressure] ?? b.pressure}
                    </span>
                  </>
                }
                meta={
                  <>
                    Plafond {micros(b.limitMicros)} · dépensé {micros(b.spentMicros)} · réservé{" "}
                    {micros(b.reservedMicros)}
                    <br />
                    {b.activeRuns}/{b.maxConcurrent} simultanées · {b.windowRuns}/{b.maxRuns}{" "}
                    exécutions sur {b.windowSeconds} s · révision {b.revision}
                  </>
                }
              />
            ))}
          </Rows>
        )}
        {projects.data && (
          <BudgetForm
            budgets={data.budgets}
            projects={projects.data}
            disabled={disabled}
            post={post}
          />
        )}
      </Section>
      <Section
        title="Catalogue tarifaire revu"
        count={data.prices.length}
        description="Catalogue revu par vous, sans prix fournisseur automatique. Sans tarif, une estimation reste inconnue."
      >
        {!data.prices.length ? (
          <p className="ds-empty-line">Aucun tarif revu.</p>
        ) : (
          <div className="telemetry-records">
            {data.prices.map((p) => (
              <details className="telemetry-record" key={p.id}>
                <summary>
                  {p.price.provider} · {p.price.model} · {p.price.revision} ·{" "}
                  {Date.parse(p.price.expiresAt) <= Date.now() ? "Expiré" : "Revu"}
                </summary>
                <p>
                  Source : {p.price.source} · revue {timestamp(p.price.reviewedAt)} · expiration{" "}
                  {timestamp(p.price.expiresAt)} · TTL cache{" "}
                  {p.price.cacheWriteTtl ?? "Non renseigné"}
                </p>
                {USAGE_CATEGORIES.map((k) => (
                  <p key={k}>
                    {k} : {micros(p.price.ratesMicrosPerMillion[k])} / million
                  </p>
                ))}
              </details>
            ))}
          </div>
        )}
        <PriceCatalogForm post={post} disabled={disabled} />
        <PriceForm post={post} disabled={disabled} />
      </Section>
      <Section
        title="Factures importées et écarts"
        count={data.invoices.length}
        description="Import déclaré par l’opérateur, sans vérification du compte fournisseur. La réconciliation ne rembourse pas les charges conservatrices."
      >
        {!data.invoices.length ? (
          <p className="ds-empty-line">Aucune facture importée.</p>
        ) : (
          <div className="telemetry-records">
            {data.invoices.map((invoice) => (
              <details key={invoice.id} className="telemetry-record">
                <summary>
                  {invoice.invoice.invoiceId} · {invoice.invoice.source} ·{" "}
                  {invoice.invoice.provider}
                </summary>
                <p>
                  {timestamp(invoice.invoice.periodStart)} — {timestamp(invoice.invoice.periodEnd)}{" "}
                  · importé {timestamp(invoice.importedAt)}
                </p>
                {invoice.invoice.lines.map((line) => (
                  <p key={line.lineId}>
                    {line.lineId} · tentative {line.attemptId ?? "Non liée"} ·{" "}
                    {micros(line.amountMicros)}
                  </p>
                ))}
                <h3>Historique de réconciliation</h3>
                {invoice.reconciliations.map((r) => (
                  <p
                    key={`${r.at}:${r.matched}:${r.unmatched}:${r.unknown}:${r.discrepancyMicros}`}
                  >
                    {timestamp(r.at)} · {r.matched} liées · {r.unmatched} non liées · {r.unknown}{" "}
                    inconnues · écart {micros(r.discrepancyMicros)}
                  </p>
                ))}
                <Button
                  variant="outline"
                  disabled={disabled}
                  onClick={() =>
                    void post(`/usage/invoices/${invoice.id}/reconcile`, {}).catch(() => undefined)
                  }
                >
                  Réconcilier la facture
                </Button>
              </details>
            ))}
          </div>
        )}
        {projects.data && <InvoiceForm projects={projects.data} post={post} disabled={disabled} />}
      </Section>
      {mutation.isError && <Failure error={mutation.error} />}
      <Section
        title="Ressources réellement observées"
        description="Mesures locales et appels d’outils, globaux et indépendants des filtres. Un plafond d’allocation n’est pas une consommation."
      >
        {resources.isError ? (
          <Failure error={resources.error} retry={() => void resources.refetch()} />
        ) : !resources.data ? (
          <Loading />
        ) : !resources.data.records.length ? (
          <p className="ds-empty-line">Aucune mesure conservée.</p>
        ) : (
          <>
            {resources.data.truncated && <Note>Inventaire tronqué.</Note>}
            <Rows label="Ressources observées">
              {resources.data.records.map((r) => (
                <Row
                  key={r.id}
                  title={`${r.name} · ${r.state} · ${r.completeness}`}
                  meta={
                    <>
                      {r.projectId} / {r.environmentId} · exécution {r.runId} ·{" "}
                      {timestamp(r.occurredAt)} · {r.source}
                      <br />
                      {r.measurements.length
                        ? r.measurements.map((m) => `${m.value} ${m.unit}`).join(" · ")
                        : "Mesures inconnues"}
                    </>
                  }
                />
              ))}
            </Rows>
          </>
        )}
      </Section>
    </div>
  );
}
