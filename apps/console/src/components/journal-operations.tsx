import type { OperationView } from "@godseye/contracts";
import { useQuery } from "@tanstack/react-query";
import { AuditIntegrityPanel } from "@/components/audit-integrity-panel";
import { Row, Rows, Section } from "@/components/ds/layout";
import { Failure, Loading, Status } from "@/components/shared";
import { resource, timestamp } from "@/lib/api";

/**
 * Executed operations and the journal's tamper evidence. The audit entries themselves live in
 * the Chronologie view, so they are not listed a second time here.
 */
export function JournalOperations() {
  const operations = useQuery(resource<OperationView[]>("operations", "/operations"));
  return (
    <div className="section-gap">
      <Section
        title="Journal des opérations"
        count={operations.data?.length}
        description="Les actions exécutées sur votre espace, avec leur état et la révision qu’elles ont produite."
      >
        {operations.isError ? (
          <Failure error={operations.error} retry={() => void operations.refetch()} />
        ) : !operations.data ? (
          <Loading />
        ) : !operations.data.length ? (
          <p className="ds-empty-line">
            Aucune opération pour le moment. Valider la configuration d’un projet enregistre la
            première.
          </p>
        ) : (
          <Rows label="Opérations">
            {operations.data.map((operation) => (
              <Row
                key={operation.id}
                title={<span className="mono">{operation.action}</span>}
                meta={
                  <>
                    Révision {operation.revision} ·{" "}
                    <time dateTime={operation.createdAt}>{timestamp(operation.createdAt)}</time>
                  </>
                }
                aside={<Status value={operation.status} />}
              />
            ))}
          </Rows>
        )}
      </Section>
      <AuditIntegrityPanel />
    </div>
  );
}
