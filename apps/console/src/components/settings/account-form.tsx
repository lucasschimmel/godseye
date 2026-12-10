import {
  PROJECT_ROLE_LABEL,
  type ProjectGrantView,
  type ProjectRoleValue,
  type ProjectView,
} from "@godseye/contracts";
import { useId, useState } from "react";
import { Field, FieldGrid, FormActions, Note } from "@/components/ds/layout";
import { Button } from "@/components/ui/button";
import type { AccountDraft } from "@/lib/accounts";

export const ROLE_HELP = {
  admin:
    "Pilotage complet de la plateforme (projets, serveur, livraison, données, Hermes, secrets) et gestion des comptes membres.",
  member:
    "Accès limité aux projets cochés ci-dessous. Aucun accès au serveur, aux secrets, à Hermes ni au journal.",
} as const;
export const PROJECT_ROLE_HELP: Record<ProjectRoleValue, string> = {
  viewer: "voit le projet, ses environnements, ses domaines et son cycle de vie",
  editor: "peut aussi modifier sa description, ses environnements et lancer la validation",
};

/** Per-project access picker: no access, read, or contribution. */
export function GrantPicker({
  projects,
  grants,
  onChange,
  disabled,
}: {
  projects: ProjectView[];
  grants: ProjectGrantView[];
  onChange: (grants: ProjectGrantView[]) => void;
  disabled?: boolean;
}) {
  if (projects.length === 0)
    return <p className="faint small">Aucun projet n’existe encore : créez-en un d’abord.</p>;
  const roleOf = (projectId: string) =>
    grants.find((grant) => grant.projectId === projectId)?.role ?? "";
  return (
    <ul className="grant-picker" aria-label="Accès par projet">
      {projects.map((project) => (
        <li key={project.id}>
          <label htmlFor={`grant-${project.id}`}>
            <strong>{project.name}</strong>
            <span className="mono faint small">{project.slug}</span>
          </label>
          <select
            id={`grant-${project.id}`}
            value={roleOf(project.id)}
            disabled={disabled}
            onChange={(event) => {
              const others = grants.filter((grant) => grant.projectId !== project.id);
              const role = event.target.value as ProjectRoleValue | "";
              onChange(role ? [...others, { projectId: project.id, role }] : others);
            }}
          >
            <option value="">Aucun accès</option>
            <option value="viewer">{PROJECT_ROLE_LABEL.viewer}</option>
            <option value="editor">{PROJECT_ROLE_LABEL.editor}</option>
          </select>
        </li>
      ))}
    </ul>
  );
}

/** Name, contact, role and project grants of an account; used to create and to edit. */
export function AccountForm({
  initial,
  projects,
  canAssignAdmin,
  submitLabel,
  busy,
  onSubmit,
  onCancel,
}: {
  initial: AccountDraft;
  projects: ProjectView[];
  canAssignAdmin: boolean;
  submitLabel: string;
  busy: boolean;
  onSubmit: (draft: AccountDraft) => void;
  onCancel?: () => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<AccountDraft>(initial);
  const set = (patch: Partial<AccountDraft>) => setDraft((current) => ({ ...current, ...patch }));
  return (
    <form
      className="ds-form account-form"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(draft);
      }}
    >
      <FieldGrid pairs>
        <Field id={`${id}-name`} label="Nom affiché">
          <input
            id={`${id}-name`}
            required
            maxLength={80}
            value={draft.name}
            placeholder="Camille Martin"
            onChange={(event) => set({ name: event.target.value })}
          />
        </Field>
        <Field id={`${id}-email`} label="E-mail de contact" hint="Facultatif, pour vous repérer.">
          <input
            id={`${id}-email`}
            type="email"
            maxLength={254}
            value={draft.email}
            placeholder="camille@exemple.fr"
            onChange={(event) => set({ email: event.target.value })}
          />
        </Field>
      </FieldGrid>
      <fieldset className="role-choice">
        <legend>Rôle</legend>
        {(["member", "admin"] as const).map((role) => (
          <label key={role} className={draft.role === role ? "selected" : ""}>
            <input
              type="radio"
              name={`${id}-role`}
              value={role}
              checked={draft.role === role}
              disabled={role === "admin" && !canAssignAdmin}
              onChange={() => set({ role })}
            />
            <span>
              <strong>{role === "admin" ? "Administrateur" : "Membre"}</strong>
              <small>{ROLE_HELP[role]}</small>
            </span>
          </label>
        ))}
      </fieldset>
      {!canAssignAdmin && (
        <Note>Seul le propriétaire peut créer ou modifier un compte administrateur.</Note>
      )}
      {draft.role === "member" ? (
        <div className="grant-section">
          <h3>Projets accessibles</h3>
          <p className="faint small">
            {PROJECT_ROLE_LABEL.viewer} : {PROJECT_ROLE_HELP.viewer}. {PROJECT_ROLE_LABEL.editor} :{" "}
            {PROJECT_ROLE_HELP.editor}. Le dépôt, la livraison, les données et le cycle de vie
            restent aux administrateurs.
          </p>
          <GrantPicker
            projects={projects}
            grants={draft.grants}
            onChange={(grants) => set({ grants })}
          />
        </div>
      ) : (
        <Note>Un administrateur voit et pilote tous les projets ; aucun accès par projet.</Note>
      )}
      <FormActions note="Une confirmation par clé d’accès peut vous être demandée.">
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            Annuler
          </Button>
        )}
        <Button type="submit" disabled={busy || draft.name.trim() === ""}>
          {submitLabel}
        </Button>
      </FormActions>
    </form>
  );
}
