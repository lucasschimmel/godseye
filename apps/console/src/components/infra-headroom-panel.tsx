import type { InfrastructureHeadroomView } from "@godseye/contracts";
import { Gauge, PauseCircle, PlayCircle } from "lucide-react";
import { useState } from "react";
import { Field, FormActions, Section } from "@/components/ds/layout";
import { StatusPill } from "@/components/ds/viz";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { timestamp } from "@/lib/api";
import {
  headroomReason,
  headroomResources,
  headroomScopes,
  headroomUnits,
  pressureLabels,
} from "@/lib/infra-headroom-labels";
import {
  type HeadroomEvidence,
  headroomCallToAction,
  headroomCallToActionDetail,
} from "@/lib/infra-server-truth";

type Row = InfrastructureHeadroomView["scopes"][number]["resources"][number];
const amount = (value: number | null, unit: Row["unit"]) =>
  value === null ? "Inconnu" : `${value.toLocaleString("fr-FR")} ${headroomUnits[unit]}`;

interface Props {
  data: InfrastructureHeadroomView;
  busy: boolean;
  onAdmission: (state: "open" | "paused", reason?: string) => void;
  /** "table" shows the pressure tables; otherwise the missing step is shown instead of a wall of unknowns. */
  evidence?: HeadroomEvidence;
  /** Where the inventory declaration lives, for the "declare" call to action. */
  declareHref?: string;
}

/** Headroom per scope, the heavy-task queue and the admission switch. */
export function InfrastructureHeadroomPanel({
  data,
  busy,
  onAdmission,
  evidence = "table",
  declareHref = "#inventaire-souhaite",
}: Props) {
  return (
    <div className="section-gap">
      <Section
        label="Marge et pression"
        title="Marge et pression"
        description={
          evidence === "table"
            ? `Sous tension à ${Math.round(data.thresholds.warn * 100)} % d’occupation (engagé plus réserve protégée), critique à ${Math.round(data.thresholds.critical * 100)} %. Sans mesure fiable, l’état reste inconnu, jamais sain.`
            : undefined
        }
        actions={
          evidence === "table" && (
            <span className={`pressure-badge pressure-${data.pressure}`}>
              <Gauge size={14} /> Pression globale : {pressureLabels[data.pressure]}
            </span>
          )
        }
      >
        {evidence !== "table" && (
          <div className="headroom-call" data-testid="headroom-call-to-action">
            <h3>{headroomCallToAction[evidence]}</h3>
            <p className="ds-note">{headroomCallToActionDetail[evidence]}</p>
            {evidence === "declare" && (
              <a className="link" href={declareHref}>
                Aller à la déclaration
              </a>
            )}
          </div>
        )}
        {(evidence === "table" ? data.scopes : []).map((scope) => (
          <HeadroomScope key={scope.scope} scope={scope} />
        ))}
        <div className="headroom-queue">
          <h3>Tâches lourdes</h3>
          <p className="ds-row-meta">
            {data.heavyQueue.running} en cours sur {data.heavyQueue.maxConcurrent} ·{" "}
            {data.heavyQueue.queued} en attente sur {data.heavyQueue.maxQueued} ·{" "}
            {data.heavyQueue.full
              ? "File pleine : toute nouvelle tâche lourde est refusée."
              : "File disponible."}
          </p>
        </div>
      </Section>
      <AdmissionSwitch data={data} busy={busy} onAdmission={onAdmission} />
    </div>
  );
}

function HeadroomScope({ scope }: { scope: InfrastructureHeadroomView["scopes"][number] }) {
  return (
    <div className="headroom-scope">
      <h3>
        {headroomScopes[scope.scope]} · {pressureLabels[scope.pressure]}
      </h3>
      {/* The wide table scrolls sideways on narrow screens; keyboard users need to focus it. */}
      <section
        className="headroom-table-wrap"
        aria-label={`Tableau défilant : ${headroomScopes[scope.scope]}`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region must be keyboard reachable (WCAG 2.1.1)
        tabIndex={0}
      >
        <table className="headroom-table">
          <caption className="sr-only">{headroomScopes[scope.scope]}</caption>
          <thead>
            <tr>
              <th scope="col">Ressource</th>
              <th scope="col">Capacité</th>
              <th scope="col">Engagé</th>
              <th scope="col">Réserve protégée</th>
              <th scope="col">Libre</th>
              <th scope="col">État</th>
            </tr>
          </thead>
          <tbody>
            {scope.resources.map((row) => (
              <tr key={row.resource} title={headroomReason(row.reason)}>
                <th scope="row">{headroomResources[row.resource]}</th>
                <td>{amount(row.capacity, row.unit)}</td>
                <td>{amount(row.committed, row.unit)}</td>
                <td>{amount(row.protectedReserve, row.unit)}</td>
                <td>{amount(row.free, row.unit)}</td>
                <td>
                  <span className={`pressure-badge pressure-${row.pressure}`}>
                    {pressureLabels[row.pressure]}
                  </span>
                  {row.reason && <small> {headroomReason(row.reason)}</small>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function AdmissionSwitch({ data, busy, onAdmission }: Omit<Props, "evidence" | "declareHref">) {
  const [reason, setReason] = useState("");
  const paused = data.admission.state === "paused";
  return (
    <Section
      label="Admission des environnements"
      title={paused ? "Admission suspendue" : "Admission ouverte"}
      actions={
        <StatusPill tone={paused ? "warn" : "ok"}>{paused ? "Suspendue" : "Ouverte"}</StatusPill>
      }
      description="La suspension bloque les nouvelles admissions. Les lectures, la réconciliation et les arrêts de protection continuent."
    >
      {paused ? (
        <FormActions
          note={`Motif : ${data.admission.reason ?? "non renseigné"}${data.admission.updatedAt ? ` · ${timestamp(data.admission.updatedAt)}` : ""}`}
        >
          <Button disabled={busy} onClick={() => onAdmission("open")}>
            <PlayCircle size={15} />
            Reprendre l’admission
          </Button>
        </FormActions>
      ) : (
        <form
          className="ds-form"
          onSubmit={(event) => {
            event.preventDefault();
            onAdmission("paused", reason.trim());
            setReason("");
          }}
        >
          <Field id="headroom-pause-reason" label="Motif de la suspension">
            <Input
              id="headroom-pause-reason"
              required
              minLength={3}
              maxLength={300}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </Field>
          <FormActions>
            <Button type="submit" variant="outline" disabled={busy}>
              <PauseCircle size={15} />
              Suspendre l’admission
            </Button>
          </FormActions>
        </form>
      )}
    </Section>
  );
}
