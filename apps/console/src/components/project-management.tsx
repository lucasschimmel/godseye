import type { EnvironmentView, ProjectView } from "@godseye/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { api } from "@/lib/api";
import { Field, FieldGrid, FormActions } from "./ds/layout";
import { Failure } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

const budgets = [
  { key: "memoryMiB", label: "Mémoire (MiB)", value: 2048, min: 128, max: 65536 },
  { key: "cpuMilliCores", label: "CPU (millicœurs)", value: 1000, min: 100, max: 16000 },
  { key: "diskGiB", label: "Stockage (GiB)", value: 20, min: 1, max: 1024 },
] as const;
const localDateTime = (value: string | number) => {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const expiry = () => localDateTime(Date.now() + 7 * 86400000);
function formData(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  return new FormData(event.currentTarget);
}
function limits(data: FormData) {
  return Object.fromEntries(budgets.map(({ key }) => [key, Number(data.get(key))]));
}
function useManagement(path: string, method: "POST" | "PUT") {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (body: unknown) =>
      api(path, {
        method,
        body: JSON.stringify(body),
        headers: { "idempotency-key": crypto.randomUUID() },
      }),
    onSuccess: () => cache.invalidateQueries(),
  });
}
export function ProjectMetadataForm({ project }: { project: ProjectView }) {
  const mutation = useManagement(`/projects/${project.id}`, "PUT");
  return (
    <form
      key={project.revision}
      className="ds-form"
      aria-label="Modifier le projet"
      onSubmit={(event) => {
        const data = formData(event);
        mutation.mutate({
          expectedRevision: project.revision,
          name: data.get("name"),
          description: data.get("description"),
        });
      }}
    >
      <FieldGrid pairs>
        <Field
          id="project-metadata-name"
          label="Nom du projet"
          wide
          hint={
            <>
              Identifiant <span className="mono">{project.slug}</span>, non modifiable ici.
            </>
          }
        >
          <Input
            id="project-metadata-name"
            name="name"
            required
            minLength={2}
            maxLength={80}
            defaultValue={project.name}
          />
        </Field>
        <Field id="project-metadata-description" label="Description du projet" wide>
          <Textarea
            id="project-metadata-description"
            name="description"
            maxLength={500}
            placeholder="À quoi sert ce projet, pour qui."
            defaultValue={project.description}
          />
        </Field>
      </FieldGrid>
      {mutation.isError && <Failure error={mutation.error} />}
      <FormActions
        note={
          mutation.isSuccess ? (
            <span role="status" className="ok-text">
              Projet enregistré.
            </span>
          ) : undefined
        }
      >
        <Button type="submit" disabled={mutation.isPending}>
          Enregistrer le projet
        </Button>
      </FormActions>
    </form>
  );
}
export function PreviewEnvironmentForm({ project }: { project: ProjectView }) {
  const mutation = useManagement(`/projects/${project.id}/environments`, "POST");
  const previews = project.environments.filter((env) => env.kind === "preview").length;
  return (
    <form
      className="ds-form"
      aria-label="Créer un aperçu persistant"
      onSubmit={(event) => {
        const data = formData(event);
        mutation.mutate({
          expectedProjectRevision: project.revision,
          kind: "preview",
          name: data.get("name"),
          expiresAt: new Date(String(data.get("expiry"))).toISOString(),
          ...limits(data),
        });
      }}
    >
      <FieldGrid pairs>
        <Field id="preview-name" label="Nom de l’aperçu" hint="Minuscules, chiffres et tirets.">
          <Input
            name="name"
            id="preview-name"
            required
            minLength={2}
            maxLength={40}
            pattern="[a-z][a-z0-9-]+"
            placeholder="recette-client"
          />
        </Field>
        <Field id="preview-expiry" label="Expiration de l’aperçu" hint="Trente jours au plus.">
          <Input
            id="preview-expiry"
            name="expiry"
            type="datetime-local"
            required
            defaultValue={expiry()}
          />
        </Field>
      </FieldGrid>
      <EnvironmentBudgets />
      {mutation.isError && <Failure error={mutation.error} />}
      <FormActions
        note={
          mutation.isSuccess ? (
            <span role="status">Aperçu enregistré, ressources non provisionnées.</span>
          ) : (
            `Huit aperçus au maximum (${previews} / 8). L’expiration ne confirme pas un arrêt physique.`
          )
        }
      >
        <Button type="submit" disabled={mutation.isPending || previews >= 8}>
          Créer l’aperçu
        </Button>
      </FormActions>
    </form>
  );
}
function EnvironmentBudgets({ environment }: { environment?: EnvironmentView }) {
  return (
    <FieldGrid dense>
      {budgets.map((budget) => {
        const id = `${environment?.id ?? "preview"}-${budget.key}`;
        return (
          <Field key={budget.key} id={id} label={budget.label}>
            <Input
              id={id}
              name={budget.key}
              type="number"
              required
              min={budget.min}
              max={budget.max}
              defaultValue={environment?.[budget.key] ?? budget.value}
            />
          </Field>
        );
      })}
    </FieldGrid>
  );
}
export function EnvironmentMetadataForm({
  project,
  environment,
}: {
  project: ProjectView;
  environment: EnvironmentView;
}) {
  const mutation = useManagement(`/projects/${project.id}/environments/${environment.id}`, "PUT");
  return (
    <details className="environment-edit">
      <summary>Modifier les limites et le nom</summary>
      <form
        key={`${environment.revision}-${project.revision}`}
        className="ds-form"
        aria-label={`Modifier ${environment.name}`}
        onSubmit={(event) => {
          const data = formData(event);
          mutation.mutate({
            expectedProjectRevision: project.revision,
            expectedRevision: environment.revision,
            name: data.get("name"),
            expiresAt:
              environment.kind === "preview"
                ? new Date(String(data.get("expiry"))).toISOString()
                : null,
            ...limits(data),
          });
        }}
      >
        <FieldGrid pairs>
          <Field id={`${environment.id}-name`} label="Nom de l’environnement">
            <Input
              name="name"
              id={`${environment.id}-name`}
              required
              minLength={2}
              maxLength={40}
              pattern="[a-z][a-z0-9-]+"
              defaultValue={environment.name}
            />
          </Field>
          {environment.kind === "preview" && (
            <Field id={`${environment.id}-expiry`} label="Expiration de l’environnement">
              <Input
                name="expiry"
                id={`${environment.id}-expiry`}
                type="datetime-local"
                required
                defaultValue={
                  environment.expiresAt ? localDateTime(environment.expiresAt) : undefined
                }
              />
            </Field>
          )}
        </FieldGrid>
        <EnvironmentBudgets environment={environment} />
        {mutation.isError && <Failure error={mutation.error} />}
        <FormActions
          note={
            mutation.isSuccess ? (
              <span role="status" className="ok-text">
                Environnement enregistré.
              </span>
            ) : (
              "Les limites enregistrées sont demandées. Une allocation existante conserve son profil vérifié."
            )
          }
        >
          <Button type="submit" variant="outline" disabled={mutation.isPending}>
            Enregistrer l’environnement
          </Button>
        </FormActions>
      </form>
    </details>
  );
}
