import type { RecoveryOverviewView, ServerObservationView } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { Failure, Loading } from "@/components/shared";
import { resource, timestamp } from "@/lib/api";
import { serverUnknownLabel } from "@/lib/server-labels";
import { Section } from "./ds/layout";
import { TableScroll } from "./table-scroll";

const age = (hours: number | null) => (hours === null ? "Inconnu" : `il y a ${hours} h`);
const offhostLabel: Record<string, string> = {
  ok: "Copie hors hôte à jour",
  not_configured: "Copie hors hôte non configurée",
};

function hostCopy(host: ServerObservationView["host"]): string {
  if (host.state === "unknown")
    return `Inconnu · ${serverUnknownLabel[host.reason]} (le rapport de l’hôte n’est pas lisible depuis la VM).`;
  const copy = host.health.offhostBackup;
  if (!copy) return "Le rapport de l’hôte ne mentionne pas la copie hors hôte.";
  const when = copy.recordedAt ? ` · enregistrée le ${timestamp(copy.recordedAt)}` : "";
  return `${offhostLabel[copy.state] ?? `État « ${copy.state} »`}${when}`;
}

/**
 * Real backup cadence and evidence: ages come from the status files the backup runner writes, the
 * off-host state from the host report, and restore tests only from verified platform recoveries.
 */
export function BackupSchedulePanel() {
  const server = useQuery({
    ...resource<ServerObservationView>("server-observation", "/infrastructure/server"),
    refetchInterval: 60_000,
  });
  const recovery = useQuery(resource<RecoveryOverviewView>("recovery", "/recovery"));
  const lastRestoreTest = recovery.data?.backups
    .map((backup) => backup.verifiedAt)
    .filter((value): value is string => value !== null)
    .sort()
    .at(-1);
  return (
    <Section
      label="Cadence réelle des sauvegardes"
      title="Cadence réelle des sauvegardes"
      description="Âges lus dans les fichiers d’état écrits par pgBackRest dans chaque cellule. Une valeur absente est affichée « Inconnu », jamais comme récente."
    >
      {server.isPending ? (
        <Loading />
      ) : server.isError ? (
        <Failure error={server.error} retry={() => void server.refetch()} />
      ) : server.data.pgBackup.state === "unknown" ? (
        <p className="ds-empty-line">
          Inconnu · {serverUnknownLabel[server.data.pgBackup.reason]}.
        </p>
      ) : server.data.pgBackup.cells.length === 0 ? (
        <p className="ds-empty-line">Aucune cellule n’a encore écrit de statut de sauvegarde.</p>
      ) : (
        <TableScroll label="Tableau défilant : sauvegardes par cellule">
          <table className="headroom-table">
            <caption className="sr-only">Âge des sauvegardes par cellule</caption>
            <thead>
              <tr>
                <th scope="col">Cellule</th>
                <th scope="col">Dernière complète</th>
                <th scope="col">Dernière différentielle</th>
                <th scope="col">Dernier contrôle WAL</th>
                <th scope="col">Dépôt pgBackRest</th>
              </tr>
            </thead>
            <tbody>
              {server.data.pgBackup.cells.map((cell) => (
                <tr key={cell.allocationId}>
                  <th scope="row">{cell.allocationId.slice(0, 8)}</th>
                  <td>{age(cell.fullAgeHours)}</td>
                  <td>{age(cell.differentialAgeHours)}</td>
                  <td>{age(cell.archiveCheckAgeHours)}</td>
                  <td>
                    {cell.archiveCheckOk ? "Contrôle réussi" : "Dernier contrôle en échec"}
                    {cell.lastFailureAt ? ` · échec le ${timestamp(cell.lastFailureAt)}` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      <dl className="kv kv-wide">
        {server.data && (
          <div>
            <dt>Copie B2 de l’hôte</dt>
            <dd>{hostCopy(server.data.host)}</dd>
          </div>
        )}
        <div>
          <dt>Dernier test de restauration enregistré</dt>
          <dd>
            {recovery.isPending
              ? "chargement…"
              : lastRestoreTest
                ? timestamp(lastRestoreTest)
                : "Aucun. La plateforme n’a vérifié aucune restauration ; les exercices de l’hôte ne sont pas enregistrés ici."}
          </dd>
        </div>
      </dl>
    </Section>
  );
}
