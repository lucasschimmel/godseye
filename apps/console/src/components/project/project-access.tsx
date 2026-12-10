import {
  ACCOUNT_ROLE_LABEL,
  ACCOUNTS_QUERY,
  type AccountsView,
  type AccountView,
  PROJECT_ROLE_LABEL,
  type ProjectRoleValue,
  type ProjectView,
} from "@godseye/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Note, Row, Rows, Section } from "@/components/ds/layout";
import { useAccess } from "@/components/owner-gate";
import { Failure, Loading } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { setProjectGrant } from "@/lib/accounts";
import { isStepUpRequired, resource } from "@/lib/api";
import { PROJECT_ROLE_HELP } from "../settings/account-form";
import { AccountStatus } from "../settings/accounts-panel";

/** Who can reach this project: everyone with platform authority, plus the granted members. */
export function ProjectAccessPanel({ project }: { project: ProjectView }) {
  const access = useAccess();
  const cache = useQueryClient();
  const accounts = useQuery(resource<AccountsView>(ACCOUNTS_QUERY, "/accounts"));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Error | null>(null);
  const [adding, setAdding] = useState("");
  const [addRole, setAddRole] = useState<ProjectRoleValue>("viewer");
  if (accounts.isError)
    return <Failure error={accounts.error} retry={() => void accounts.refetch()} />;
  if (!accounts.data) return <Loading />;
  const list = accounts.data.accounts;
  const platform = list.filter((account) => account.role !== "member");
  const granted = list.filter((account) =>
    account.grants.some((grant) => grant.projectId === project.id),
  );
  const candidates = list.filter(
    (account) => account.role === "member" && !granted.includes(account),
  );
  const roleOn = (account: AccountView) =>
    account.grants.find((grant) => grant.projectId === project.id)?.role;
  function change(account: AccountView, role: ProjectRoleValue | null) {
    setBusy(true);
    setFailure(null);
    setProjectGrant(account, project.id, role)
      .then(() => cache.invalidateQueries({ queryKey: [ACCOUNTS_QUERY] }))
      .then(() => setAdding(""))
      .catch((error: unknown) => {
        if (!isStepUpRequired(error))
          setFailure(error instanceof Error ? error : new Error("L’action n’a pas abouti."));
      })
      .finally(() => setBusy(false));
  }
  return (
    <div className="section-gap">
      {failure && <Failure error={failure} />}
      <Section
        title="Membres du projet"
        count={granted.length}
        description={`${PROJECT_ROLE_LABEL.viewer} : ${PROJECT_ROLE_HELP.viewer}. ${PROJECT_ROLE_LABEL.editor} : ${PROJECT_ROLE_HELP.editor}.`}
      >
        {granted.length === 0 ? (
          <p className="faint">Aucun membre n’a encore accès à ce projet.</p>
        ) : (
          <Rows label="Membres du projet">
            {granted.map((account) => (
              <Row
                key={account.id}
                title={
                  <>
                    <span>{account.name}</span>
                    <AccountStatus account={account} />
                  </>
                }
                meta={account.email ?? undefined}
                aside={
                  <div className="inline-actions">
                    <select
                      aria-label={`Accès de ${account.name}`}
                      value={roleOn(account)}
                      disabled={busy || !access.manageAccounts}
                      onChange={(event) => change(account, event.target.value as ProjectRoleValue)}
                    >
                      <option value="viewer">{PROJECT_ROLE_LABEL.viewer}</option>
                      <option value="editor">{PROJECT_ROLE_LABEL.editor}</option>
                    </select>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy || !access.manageAccounts}
                      onClick={() => change(account, null)}
                    >
                      Retirer l’accès
                    </Button>
                  </div>
                }
              />
            ))}
          </Rows>
        )}
        {candidates.length > 0 ? (
          <form
            className="grant-add"
            onSubmit={(event) => {
              event.preventDefault();
              const account = candidates.find((item) => item.id === adding);
              if (account) change(account, addRole);
            }}
          >
            <select
              aria-label="Membre à ajouter"
              value={adding}
              onChange={(event) => setAdding(event.target.value)}
            >
              <option value="">Choisir un membre…</option>
              {candidates.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Accès accordé"
              value={addRole}
              onChange={(event) => setAddRole(event.target.value as ProjectRoleValue)}
            >
              <option value="viewer">{PROJECT_ROLE_LABEL.viewer}</option>
              <option value="editor">{PROJECT_ROLE_LABEL.editor}</option>
            </select>
            <Button type="submit" variant="outline" size="sm" disabled={busy || !adding}>
              Donner l’accès
            </Button>
          </form>
        ) : (
          <Note>
            Pour ajouter quelqu’un, créez d’abord son compte membre dans{" "}
            <Link className="link" to="/settings" search={{ section: "comptes" }}>
              Réglages › Comptes et accès
            </Link>
            .
          </Note>
        )}
      </Section>
      <Section
        title="Accès complet"
        count={platform.length}
        description="Le propriétaire et les administrateurs voient et pilotent tous les projets."
      >
        <Rows label="Accès complet">
          {platform.map((account) => (
            <Row
              key={account.id}
              title={
                <>
                  <span>{account.name}</span>
                  <span className={`role-pill ${account.role}`}>
                    {ACCOUNT_ROLE_LABEL[account.role]}
                  </span>
                </>
              }
            />
          ))}
        </Rows>
      </Section>
    </div>
  );
}
