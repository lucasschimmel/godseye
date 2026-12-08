import type {
  DeliveryArtifactView,
  DeliveryOverviewView,
  DeliveryPreparationView,
  DeliveryUsageView,
} from "@godseye/contracts";
import { useState } from "react";
import { timestamp } from "@/lib/api";
import { Row, Rows, Section } from "./ds/layout";
import { EmptyState } from "./shared";
import { Button } from "./ui/button";

export const migrationLabels: Record<string, string> = {
  none: "Aucune migration",
  compatible: "Migration compatible (l’image précédente reste utilisable)",
  reversible: "Migration réversible (retour d’image non automatique)",
  destructive: "Migration destructive ou incompatible (approbation exacte requise)",
};
const lockLabels: Record<string, string> = {
  held: "Verrou tenu par une livraison en cours",
  uncertain: "Verrou incertain : réconciliation requise avant toute autre migration",
  released: "Verrou libéré",
};
const number = new Intl.NumberFormat("fr-FR");

export function ScanNote({ artifact }: { artifact: DeliveryArtifactView }) {
  const scanner = artifact.scanner;
  if (!scanner) return <small className="block muted">Analyse : preuve structurée absente.</small>;
  const { critical, high, medium, low, unknown } = scanner.findings;
  return (
    <small className="block muted">
      Analyse {scanner.scannerId} {scanner.version} · base {scanner.databaseDigest.slice(0, 19)} ·
      critiques {critical}, élevées {high}, moyennes {medium}, faibles {low}, non classées {unknown}
    </small>
  );
}
export function usageLine(usage: DeliveryUsageView) {
  return `CPU ${number.format(usage.cpuMilliSeconds / 1000)} s · mémoire maximale ${number.format(usage.peakMemoryMiB)} MiB · disque ${number.format(usage.diskMiB)} MiB · durée ${number.format(usage.durationMs)} ms · coût 0 (non facturé en local)`;
}
export function UsageNote({ usage }: { usage?: DeliveryUsageView }) {
  return usage ? <small className="block muted">{usageLine(usage)}</small> : null;
}
export function MigrationNote({ preparation }: { preparation: DeliveryPreparationView }) {
  if (!preparation.migration || preparation.intent !== "release") return null;
  return (
    <small className="block muted">
      {migrationLabels[preparation.migration.class]} · empreinte{" "}
      <span className="mono">{preparation.migration.hash.slice(0, 12)}</span>
    </small>
  );
}
/** A destructive migration is only admitted with explicit approval of its exact hash by a fresh owner. */
export function AdmitControl({
  preparation,
  disabled,
  post,
}: {
  preparation: DeliveryPreparationView;
  disabled: boolean;
  post: (path: string, body: unknown) => void | Promise<void>;
}) {
  const [approved, setApproved] = useState(false);
  const destructive =
    preparation.intent === "release" && preparation.migration?.class === "destructive";
  return (
    <>
      {destructive && (
        <label className="delivery-approval">
          <input
            type="checkbox"
            checked={approved}
            onChange={(event) => setApproved(event.target.checked)}
          />{" "}
          J’approuve cette migration destructive (empreinte{" "}
          {preparation.migration?.hash.slice(0, 12)})
        </label>
      )}
      <Button
        disabled={disabled || (destructive && !approved)}
        onClick={() =>
          post("/delivery/admissions", {
            preparationId: preparation.id,
            expectedHash: preparation.hash,
            ...(destructive && approved
              ? { approveMigrationHash: preparation.migration?.hash }
              : {}),
          })
        }
      >
        Exécuter cette livraison
      </Button>
    </>
  );
}
export function DeliveryResources({ overview }: { overview: DeliveryOverviewView }) {
  return (
    <Section label="Migrations et ressources" title="Migrations et ressources">
      <div className="ds-subgroup">
        <h3>
          Verrous de migration{" "}
          <span className="count-pill quiet">{overview.migrationLocks.length}</span>
        </h3>
        {!overview.migrationLocks.length ? (
          <EmptyState
            title="Aucun verrou de migration"
            description="Une migration déclarée prend un verrou unique par environnement, visible tant que son issue est incertaine."
          />
        ) : (
          <Rows label="Verrous de migration">
            {overview.migrationLocks.map((lock) => (
              <Row
                key={lock.environmentId}
                title={lockLabels[lock.state]}
                meta={`${migrationLabels[lock.migration.class]} · barrière ${lock.fence} · mis à jour ${timestamp(lock.updatedAt)}`}
              />
            ))}
          </Rows>
        )}
      </div>
      <div className="ds-subgroup">
        <h3>
          Ressources utilisées <span className="count-pill quiet">{overview.usage.length}</span>
        </h3>
        {!overview.usage.length ? (
          <EmptyState
            title="Aucune mesure de ressources"
            description="Le fournisseur local déclare CPU, mémoire, disque et durée de chaque exécution. Aucun coût n’est facturé en local."
          />
        ) : (
          <Rows label="Ressources utilisées">
            {overview.usage.map((usage) => (
              <Row
                key={usage.runId}
                title={usage.intent === "build" ? "Construction" : "Exécution de la livraison"}
                meta={`${usageLine(usage)} · enregistré ${timestamp(usage.recordedAt)}`}
              />
            ))}
          </Rows>
        )}
      </div>
    </Section>
  );
}
