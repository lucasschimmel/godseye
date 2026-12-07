import {
  JOB_EFFECT_POLICIES,
  JOB_TRIGGER_KINDS,
  type ProjectDTO,
  RegisterJobDefinition,
  type RegisterJobDefinitionInput,
} from "@godseye/contracts";
import { useState } from "react";
import { Field, FieldGrid, FormActions } from "./ds/layout";
import { effectLabels, triggerLabels } from "./jobs-labels";
import { EmptyState } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const limitFields = [
  { name: "maxConcurrent", label: "Exécutions simultanées", value: 1, min: 1, max: 16 },
  { name: "maxAttempts", label: "Tentatives maximum", value: 3, min: 1, max: 10 },
  { name: "timeoutSeconds", label: "Délai maximal (secondes)", value: 300, min: 1, max: 86400 },
  { name: "retentionDays", label: "Rétention (jours)", value: 30, min: 1, max: 365 },
] as const;
const slugPattern = "[a-z][a-z0-9.\\-]{0,63}";
const slugHint = "Minuscules, chiffres, points et tirets.";

export function JobsRegisterForm({
  projects,
  heldEnvironmentIds,
  disabled,
  submit,
}: {
  projects: ProjectDTO[];
  heldEnvironmentIds: string[];
  disabled: boolean;
  submit: (input: RegisterJobDefinitionInput) => void;
}) {
  const [projectId, setProjectId] = useState("");
  const [environmentId, setEnvironmentId] = useState("");
  const [triggerKind, setTriggerKind] = useState<(typeof JOB_TRIGGER_KINDS)[number]>("manual");
  const [problem, setProblem] = useState<string | null>(null);
  const open = (project: ProjectDTO) =>
    project.status === "suspended"
      ? []
      : project.environments.filter(
          (env) => !env.recoveryHold && !env.deliveryHold && !heldEnvironmentIds.includes(env.id),
        );
  const candidates = projects.filter((row) => open(row).length > 0);
  const project = candidates.find((row) => row.id === projectId) ?? candidates[0];
  const environments = project ? open(project) : [];
  const environment = environments.find((row) => row.id === environmentId) ?? environments[0];
  if (!project || !environment)
    return (
      <EmptyState
        title="Aucun environnement admissible"
        description="Créez un projet, ou attendez la fin des protections de restauration ou d’arrêt : aucune définition ne peut être enregistrée sur un environnement suspendu."
      />
    );
  return (
    <div className="ds-form">
      <FieldGrid pairs>
        <Field id="jobs-project" label="Projet">
          <select
            id="jobs-project"
            value={project.id}
            onChange={(event) => {
              setProjectId(event.target.value);
              setEnvironmentId("");
            }}
          >
            {candidates.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        </Field>
        <Field id="jobs-environment" label="Environnement">
          <select
            id="jobs-environment"
            value={environment.id}
            onChange={(event) => setEnvironmentId(event.target.value)}
          >
            {environments.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        </Field>
      </FieldGrid>
      <form
        className="ds-form"
        key={`${project.id}:${environment.id}:${environment.revision}`}
        aria-label="Enregistrer une définition de job"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const trigger =
            triggerKind === "cron"
              ? { kind: "cron", cron: String(data.get("cron")).trim() }
              : triggerKind === "event"
                ? { kind: "event", eventType: String(data.get("eventType")).trim() }
                : { kind: "manual" };
          const parsed = RegisterJobDefinition.safeParse({
            projectId: project.id,
            environmentId: environment.id,
            expectedEnvironmentRevision: environment.revision,
            name: String(data.get("name")).trim(),
            handler: String(data.get("handler")).trim(),
            trigger,
            effectPolicy: String(data.get("effectPolicy")),
            limits: Object.fromEntries(limitFields.map((f) => [f.name, Number(data.get(f.name))])),
          });
          if (!parsed.success) {
            const paths = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
            setProblem(`Vérifiez : ${paths.join(", ")}.`);
            return;
          }
          setProblem(null);
          submit(parsed.data);
        }}
      >
        <FieldGrid pairs>
          <Field id="jobs-name" label="Nom du job" hint={slugHint}>
            <Input id="jobs-name" name="name" required maxLength={64} pattern={slugPattern} />
          </Field>
          <Field id="jobs-handler" label="Gestionnaire (handler)" hint={slugHint}>
            <Input id="jobs-handler" name="handler" required maxLength={64} pattern={slugPattern} />
          </Field>
          <Field id="jobs-trigger" label="Déclencheur">
            <select
              id="jobs-trigger"
              value={triggerKind}
              onChange={(event) =>
                setTriggerKind(event.target.value as (typeof JOB_TRIGGER_KINDS)[number])
              }
            >
              {JOB_TRIGGER_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {triggerLabels[kind]}
                </option>
              ))}
            </select>
          </Field>
          <Field id="jobs-effect" label="Politique d’effet">
            <select id="jobs-effect" name="effectPolicy" defaultValue="idempotent">
              {JOB_EFFECT_POLICIES.map((kind) => (
                <option key={kind} value={kind}>
                  {effectLabels[kind]}
                </option>
              ))}
            </select>
          </Field>
          {triggerKind === "cron" && (
            <Field id="jobs-cron" label="Expression cron UTC à cinq champs" wide>
              <Input
                id="jobs-cron"
                name="cron"
                required
                maxLength={64}
                defaultValue="0 * * * *"
                pattern="([0-9*/,\-]+\s+){4}[0-9*/,\-]+"
              />
            </Field>
          )}
          {triggerKind === "event" && (
            <Field id="jobs-event" label="Type d’événement" wide>
              <Input
                id="jobs-event"
                name="eventType"
                required
                maxLength={64}
                pattern={slugPattern}
              />
            </Field>
          )}
        </FieldGrid>
        <FieldGrid dense>
          {limitFields.map((field) => (
            <Field key={field.name} id={`jobs-${field.name}`} label={field.label}>
              <Input
                id={`jobs-${field.name}`}
                name={field.name}
                type="number"
                step={1}
                defaultValue={field.value}
                min={field.min}
                max={field.max}
                required
              />
            </Field>
          ))}
        </FieldGrid>
        {problem && (
          <p className="jobs-problem" role="alert">
            {problem}
          </p>
        )}
        <FormActions note="Aucun secret n’est demandé ici. Le job reste lié à ce projet et cet environnement.">
          <Button disabled={disabled} type="submit">
            Enregistrer la définition
          </Button>
        </FormActions>
      </form>
    </div>
  );
}
