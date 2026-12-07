import type { JobDefinitionView, JobRunView } from "@godseye/contracts";
import { useState } from "react";
import { timestamp } from "@/lib/api";
import { Note, Row, Rows, Section } from "./ds/layout";
import { JobState, runStateLabels, triggerLabels } from "./jobs-labels";
import { EmptyState } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const cancellable = ["queued", "running"];

function CancelForm({
  run,
  disabled,
  post,
}: {
  run: JobRunView;
  disabled: boolean;
  post: (path: string, body: unknown) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <Button variant="outline" disabled={disabled} onClick={() => setOpen(true)}>
        Annuler
      </Button>
    );
  return (
    <form
      className="jobs-inline-form"
      aria-label="Annuler l’exécution"
      onSubmit={(event) => {
        event.preventDefault();
        const reason = String(new FormData(event.currentTarget).get("reason")).trim();
        if (reason.length < 3) return;
        post(`/jobs/runs/${run.id}/cancel`, { reason });
        setOpen(false);
      }}
    >
      <label htmlFor={`cancel-${run.id}`}>
        Motif de l’annulation
        <Input id={`cancel-${run.id}`} name="reason" required minLength={3} maxLength={240} />
      </label>
      <div className="jobs-actions">
        <Button disabled={disabled} type="submit">
          Confirmer l’annulation
        </Button>
        <Button variant="outline" type="button" onClick={() => setOpen(false)}>
          Garder l’exécution
        </Button>
      </div>
    </form>
  );
}

function ReconcileForm({
  run,
  disabled,
  post,
}: {
  run: JobRunView;
  disabled: boolean;
  post: (path: string, body: unknown) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <Button variant="outline" disabled={disabled} onClick={() => setOpen(true)}>
        Réconcilier
      </Button>
    );
  return (
    <form
      className="jobs-inline-form"
      aria-label="Réconcilier l’exécution"
      onSubmit={(event) => {
        event.preventDefault();
        const evidenceRef = String(new FormData(event.currentTarget).get("evidenceRef")).trim();
        if (evidenceRef.length < 8) return;
        post(`/jobs/runs/${run.id}/reconcile`, {
          expectedState: run.state,
          resolution: "probe_read_only",
          evidenceRef,
        });
        setOpen(false);
      }}
    >
      <p className="jobs-warning">
        Une sonde en lecture seule vérifie l’effet. L’exécution n’est jamais relancée
        automatiquement ; sans preuve, elle reste inconnue.
      </p>
      <label htmlFor={`reconcile-${run.id}`}>
        Référence de la preuve
        <Input
          id={`reconcile-${run.id}`}
          name="evidenceRef"
          required
          minLength={8}
          maxLength={160}
        />
      </label>
      <div className="jobs-actions">
        <Button disabled={disabled} type="submit">
          Lancer la sonde
        </Button>
        <Button variant="outline" type="button" onClick={() => setOpen(false)}>
          Fermer
        </Button>
      </div>
    </form>
  );
}

export function JobsRuns({
  runs,
  definitions,
  disabled,
  post,
}: {
  runs: JobRunView[];
  definitions: JobDefinitionView[];
  disabled: boolean;
  post: (path: string, body: unknown) => void | Promise<void>;
}) {
  const name = (id: string) => definitions.find((row) => row.id === id)?.name ?? "job supprimé";
  return (
    <Section label="Exécutions de jobs" title="Exécutions" count={runs.length}>
      {!runs.length ? (
        <EmptyState
          title="Aucune exécution"
          description="Aucun job n’a été déclenché. Les exécutions apparaîtront ici avec leur état exact, y compris les résultats incertains."
        />
      ) : (
        <Rows label="Exécutions">
          {runs.map((run) => {
            const uncertain = run.state === "unknown" || run.state === "reconciling";
            const protectedEffect =
              definitions.find((row) => row.id === run.definitionId)?.effectPolicy === "protected";
            return (
              <Row
                key={run.id}
                title={
                  <>
                    <span className="mono">{name(run.definitionId)}</span>
                    <JobState value={run.state} labels={runStateLabels} />
                  </>
                }
                meta={
                  <>
                    {triggerLabels[run.trigger]} · tentative {run.attempt} · prévu{" "}
                    {timestamp(run.scheduledFor)}
                    {run.finishedAt ? ` · terminé ${timestamp(run.finishedAt)}` : ""}
                    {run.reason ? ` · motif : ${run.reason}` : ""}
                  </>
                }
                aside={
                  cancellable.includes(run.state) || (uncertain && protectedEffect) ? (
                    <>
                      {cancellable.includes(run.state) && (
                        <CancelForm run={run} disabled={disabled} post={post} />
                      )}
                      {uncertain && protectedEffect && (
                        <ReconcileForm run={run} disabled={disabled} post={post} />
                      )}
                    </>
                  ) : undefined
                }
              >
                {uncertain && (
                  <Note>
                    Résultat incertain : l’exécution n’est jamais relancée automatiquement.
                  </Note>
                )}
              </Row>
            );
          })}
        </Rows>
      )}
    </Section>
  );
}
