import type { CreateDeliveryPolicyInput, ProjectDTO } from "@godseye/contracts";
import { useState } from "react";
import { Field, FieldGrid, FormActions } from "./ds/layout";
import { EmptyState } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const numericFields = [
  { name: "cpuMilliCores", label: "CPU par étape (millicœurs)", value: 250, min: 10, max: 64000 },
  { name: "memoryMiB", label: "Mémoire par étape (MiB)", value: 256, min: 32, max: 262144 },
  { name: "storageGiB", label: "Stockage par étape (GiB)", value: 1, min: 1, max: 4096 },
  { name: "pids", label: "Processus maximum", value: 64, min: 8, max: 4096 },
  {
    name: "maxArtifactMiB",
    label: "Taille maximale d’artefact (MiB)",
    value: 128,
    min: 1,
    max: 4096,
  },
  {
    name: "maxConcurrentPreviews",
    label: "Previews simultanées maximum",
    value: 3,
    min: 0,
    max: 8,
  },
  { name: "previewTtlHours", label: "Durée d’une preview (heures)", value: 72, min: 1, max: 720 },
] as const;
function expiry() {
  const date = new Date(Date.now() + 7 * 86400000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
export function DeliveryPolicyForm({
  projects,
  disabled,
  submit,
}: {
  projects: ProjectDTO[];
  disabled: boolean;
  submit: (input: CreateDeliveryPolicyInput) => void;
}) {
  const [projectId, setProjectId] = useState(""),
    [environmentId, setEnvironmentId] = useState("");
  const bound = projects.filter((project) => project.repository && project.status !== "suspended");
  const eligible = bound.filter((project) =>
    project.environments.some(
      (env) =>
        ["development", "production"].includes(env.kind) && !env.recoveryHold && !env.deliveryHold,
    ),
  );
  const project = eligible.find((row) => row.id === projectId) ?? eligible[0];
  const environments =
    project?.environments.filter(
      (env) =>
        ["development", "production"].includes(env.kind) && !env.recoveryHold && !env.deliveryHold,
    ) ?? [];
  const environment = environments.find((row) => row.id === environmentId) ?? environments[0];
  if (!project || !environment)
    return (
      <EmptyState
        title={
          bound.length ? "Aucun environnement admissible" : "Associez un dépôt GitHub à un projet"
        }
        description={
          bound.length
            ? "Les environnements disponibles sont suspendus par une protection. Aucune politique ne peut contourner une attente de restauration ou d’arrêt."
            : "L’association du dépôt et de sa branche se fait dans la fiche du projet. Vous pourrez ensuite préparer une politique de livraison locale."
        }
      />
    );
  return (
    <div className="ds-form">
      <FieldGrid pairs>
        <Field
          id="delivery-project"
          label="Projet"
          hint={
            <span className="mono">
              {project.repository?.fullName} · {project.repository?.branch}
            </span>
          }
        >
          <select
            id="delivery-project"
            value={project.id}
            onChange={(event) => {
              setProjectId(event.target.value);
              setEnvironmentId("");
            }}
          >
            {eligible.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        </Field>
        <Field id="delivery-environment" label="Environnement cible">
          <select
            id="delivery-environment"
            value={environment.id}
            onChange={(event) => setEnvironmentId(event.target.value)}
          >
            {environments.map((row) => (
              <option key={row.id} value={row.id}>
                {row.kind === "production" ? "Production" : "Développement"}
              </option>
            ))}
          </select>
        </Field>
      </FieldGrid>
      <form
        className="ds-form"
        key={`${project.id}:${project.revision}:${environment.id}:${environment.revision}`}
        aria-label="Créer une politique de livraison"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          submit({
            projectId: project.id,
            environmentId: environment.id,
            expectedProjectRevision: project.revision,
            expectedEnvironmentRevision: environment.revision,
            recipe: {
              kind: data.get("recipe") === "node" ? "node" : "static",
              context: String(data.get("context")),
            },
            requiredChecks: String(data.get("checks"))
              .split(",")
              .map((value) => value.trim())
              .filter(Boolean),
            maxArtifactMiB: Number(data.get("maxArtifactMiB")),
            maxConcurrentPreviews: Number(data.get("maxConcurrentPreviews")),
            previewTtlHours: Number(data.get("previewTtlHours")),
            limits: {
              cpuMilliCores: Number(data.get("cpuMilliCores")),
              memoryMiB: Number(data.get("memoryMiB")),
              storageGiB: Number(data.get("storageGiB")),
              pids: Number(data.get("pids")),
            },
            autoDeploy: data.get("autoDeploy") === "on",
            scanThreshold: String(data.get("scanThreshold")) as
              | "critical"
              | "high"
              | "medium"
              | "low",
            expiresAt: new Date(String(data.get("expiresAt"))).toISOString(),
          });
        }}
      >
        <FieldGrid pairs>
          <Field id="delivery-recipe" label="Type d’application">
            <select
              id="delivery-recipe"
              name="recipe"
              defaultValue={project.kind === "api" ? "node" : "static"}
            >
              <option value="static">Site statique</option>
              <option value="node">Back-end Node.js</option>
            </select>
          </Field>
          <Field id="delivery-context" label="Dossier du projet">
            <Input id="delivery-context" name="context" defaultValue="." maxLength={160} required />
          </Field>
          <Field
            id="delivery-checks"
            label="Contrôles requis"
            hint="Séparés par des virgules."
            wide
          >
            <Input
              id="delivery-checks"
              name="checks"
              defaultValue="lint,test"
              required
              maxLength={512}
            />
          </Field>
        </FieldGrid>
        <FieldGrid dense>
          {numericFields.map((field) => (
            <Field key={field.name} id={`delivery-${field.name}`} label={field.label}>
              <Input
                id={`delivery-${field.name}`}
                name={field.name}
                type="number"
                defaultValue={field.value}
                min={field.min}
                max={field.max}
                required
              />
            </Field>
          ))}
        </FieldGrid>
        <FieldGrid pairs>
          <Field id="delivery-scan" label="Seuil de gravité bloquant de l’analyse">
            <select id="delivery-scan" name="scanThreshold" defaultValue="high">
              <option value="critical">Critique seulement</option>
              <option value="high">Élevée et au-dessus</option>
              <option value="medium">Moyenne et au-dessus</option>
              <option value="low">Toute vulnérabilité</option>
            </select>
          </Field>
          <Field id="delivery-expiry" label="Expiration de la politique">
            <Input
              id="delivery-expiry"
              name="expiresAt"
              type="datetime-local"
              defaultValue={expiry()}
              required
            />
          </Field>
        </FieldGrid>
        <label className="ds-check" htmlFor="delivery-auto">
          <input id="delivery-auto" name="autoDeploy" type="checkbox" />
          <span>Autoriser la livraison automatique compatible sous cette politique</span>
        </label>
        <FormActions note="Aucun secret demandé. Les previews utilisent une cellule distincte et des données synthétiques ; une migration destructive exige une approbation exacte.">
          <Button disabled={disabled} type="submit">
            Enregistrer la politique
          </Button>
        </FormActions>
      </form>
    </div>
  );
}
