import type { BackendConfigurationDTO, ProjectView } from "@godseye/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { api, resource } from "@/lib/api";
import { environmentLabel } from "@/lib/environment-labels";
import { useDeployment } from "@/lib/use-deployment";
import { Field, FieldGrid, FormActions, Note, Row, Rows, Section } from "./ds/layout";
import { StatusPill, type Tone } from "./ds/viz";
import { Failure, Loading } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type BackendState = BackendConfigurationDTO["state"];
const labels: Record<BackendState, string> = {
  unconfigured: "Non configuré",
  prepared: "Configuration préparée",
  disabled: "Désactivé",
  held: "Accès suspendu",
  stale: "Configuration à reconfirmer",
};
const tones: Record<BackendState, Tone> = {
  unconfigured: "unk",
  prepared: "decl",
  disabled: "unk",
  held: "warn",
  stale: "warn",
};
const limits = [
  { name: "maxFileMiB", label: "Taille maximale d’un fichier (MiB)", value: 16, max: 1024 },
  { name: "storageMiB", label: "Quota total de fichiers (MiB)", value: 256, max: 1048576 },
  { name: "maxFiles", label: "Nombre maximal de fichiers", value: 1000, max: 100000 },
  { name: "eventRetention", label: "Événements conservés", value: 1000, min: 10, max: 10000 },
] as const;

export function BackendPanel({ project }: { project: ProjectView }) {
  const [selected, setSelected] = useState("");
  const environment =
    project.environments.find((item) => item.id === selected) ?? project.environments[0];
  if (!environment) return null;
  return (
    <Section
      label="Backend applicatif"
      title="Backend applicatif"
      description="Comptes utilisateurs, fichiers privés et événements de votre application. Chaque environnement garde ses propres données et accès."
      actions={
        <select
          className="ds-inline-select"
          aria-label="Environnement du backend"
          value={environment.id}
          onChange={(event) => setSelected(event.target.value)}
        >
          {project.environments.map((item) => (
            <option key={item.id} value={item.id}>
              {environmentLabel(item)} · {item.name}
            </option>
          ))}
        </select>
      }
    >
      <BackendSettings key={environment.id} project={project} environmentId={environment.id} />
    </Section>
  );
}

/** Keep query/mutation hooks and their revision-keyed form together to prevent stale submissions. */
function BackendSettings({
  project,
  environmentId,
}: {
  project: ProjectView;
  environmentId: string;
}) {
  const deployment = useDeployment();
  const path = `/projects/${project.id}/environments/${environmentId}/backend`;
  const query = useQuery({
    ...resource<BackendConfigurationDTO>(`backend-${environmentId}`, path),
    refetchInterval: 5000,
  });
  const cache = useQueryClient();
  // The server requires a recent passkey; a refusal opens the shell's sheet and retries once.
  const save = useMutation({
    mutationFn: (body: unknown) =>
      api(path, {
        method: "PUT",
        body: JSON.stringify(body),
        headers: { "idempotency-key": crypto.randomUUID() },
      }),
    onSuccess: () => cache.invalidateQueries(),
  });
  if (query.isError) return <Failure error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return <Loading />;
  const data = query.data;
  const environment = project.environments.find((item) => item.id === environmentId);
  const blocked = data.state === "held" || project.status === "suspended";
  const disabled = blocked || save.isPending;
  const field = (name: string) => `backend-${environmentId}-${name}`;
  return (
    <>
      <Rows label="État du backend">
        <Row
          title="Configuration"
          meta={`Révision ${data.revision}`}
          aside={<StatusPill tone={tones[data.state]}>{labels[data.state]}</StatusPill>}
        />
        <Row
          title="Runtime hébergé"
          meta={
            deployment.isLocal
              ? "Le template local permet de tester la configuration ; le déploiement sur le serveur sera raccordé ultérieurement."
              : "La configuration s’applique quand le runtime hébergé du serveur dédié est qualifié."
          }
          aside={
            <StatusPill tone="decl">
              {deployment.isLocal
                ? "Runtime hébergé non connecté"
                : "Runtime hébergé à qualifier sur le serveur"}
            </StatusPill>
          }
        />
      </Rows>
      {blocked && (
        <p role="status" className="ds-note">
          Cet environnement est suspendu, expiré ou maintenu pour récupération. Sa configuration ne
          peut pas réactiver les services.
        </p>
      )}
      <form
        key={`${data.revision}:${project.revision}:${environment?.revision}`}
        className="ds-form"
        aria-label="Configurer le backend applicatif"
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || !environment) return;
          const values = new FormData(event.currentTarget);
          save.mutate({
            expectedRevision: data.revision,
            expectedProjectRevision: project.revision,
            expectedEnvironmentRevision: environment.revision,
            configuration: {
              enabled: values.get("enabled") === "on",
              registrationEnabled: values.get("registrationEnabled") === "on",
              allowedOrigins: String(values.get("allowedOrigins"))
                .split(/\r?\n/)
                .map((item) => item.trim())
                .filter(Boolean),
              maxFileMiB: Number(values.get("maxFileMiB")),
              storageMiB: Number(values.get("storageMiB")),
              maxFiles: Number(values.get("maxFiles")),
              eventRetention: Number(values.get("eventRetention")),
            },
          });
        }}
      >
        <Field
          id={field("allowedOrigins")}
          label="Origines autorisées, une par ligne"
          hint="Origines exactes en HTTPS, ou HTTP sur localhost pour le développement. Aucun joker."
          wide
        >
          <textarea
            id={field("allowedOrigins")}
            name="allowedOrigins"
            required
            rows={3}
            maxLength={4104}
            placeholder="http://localhost:3000"
            defaultValue={data.configuration?.allowedOrigins.join("\n") ?? ""}
            disabled={disabled}
          />
        </Field>
        <FieldGrid dense>
          {limits.map((limit) => (
            <Field key={limit.name} id={field(limit.name)} label={limit.label}>
              <Input
                id={field(limit.name)}
                type="number"
                name={limit.name}
                required
                min={"min" in limit ? limit.min : 1}
                max={limit.max}
                disabled={disabled}
                defaultValue={data.configuration?.[limit.name] ?? limit.value}
              />
            </Field>
          ))}
        </FieldGrid>
        <div className="ds-choices">
          <label className="ds-choice">
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={data.configuration?.enabled ?? true}
              disabled={disabled}
            />
            <strong>Backend activable par son runtime local</strong>
          </label>
          <label className="ds-choice">
            <input
              type="checkbox"
              name="registrationEnabled"
              defaultChecked={data.configuration?.registrationEnabled ?? false}
              disabled={disabled}
            />
            <strong>Autoriser les inscriptions utilisateurs</strong>
          </label>
        </div>
        <FormActions note="Enregistrer prépare le backend ; aucun service distant ne démarre. Votre clé d’accès est demandée si nécessaire.">
          <Button
            type="button"
            variant="outline"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw size={15} />
            Actualiser le backend
          </Button>
          <Button type="submit" disabled={disabled}>
            {save.isPending ? "Enregistrement…" : "Enregistrer le backend"}
          </Button>
        </FormActions>
      </form>
      {save.isError && <Failure error={save.error} />}
      {save.isSuccess && (
        <Note>
          <span role="status">
            Configuration du backend enregistrée. Aucun service distant n’a été démarré.
          </span>
        </Note>
      )}
    </>
  );
}
