import {
  ACCOUNT_ROLE_LABEL,
  ACCOUNTS_QUERY,
  type AccountsView,
  type AccountView,
  PROJECT_ROLE_LABEL,
  type ProjectView,
} from "@godseye/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Pause, Play, Trash2, UserPen, UserPlus } from "lucide-react";
import { useState } from "react";
import { Disclosure, Note, Row, Rows, Section } from "@/components/ds/layout";
import { useOwner } from "@/components/owner-gate";
import { Failure, Loading, SubHeading } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { WithReason } from "@/components/with-reason";
import {
  type AccountDraft,
  accountCommand,
  createAccount,
  reissueInvitation,
  updateAccount,
} from "@/lib/accounts";
import { isStepUpRequired, resource, timestamp } from "@/lib/api";
import { AccountForm } from "./account-form";
import { InvitationLink } from "./invitation-link";
import { StatePill } from "./service-identity";

type Issued = { name: string; ticket: string; expiresAt: string };
const EMPTY: AccountDraft = { name: "", email: "", role: "member", grants: [] };

export function AccountStatus({ account }: { account: AccountView }) {
  if (account.status === "suspended") return <StatePill tone="danger">Suspendu</StatePill>;
  if (!account.pending) return <StatePill tone="ok">Actif</StatePill>;
  return account.invitationExpiresAt ? (
    <StatePill tone="warn">Invitation en attente</StatePill>
  ) : (
    <StatePill tone="unk">Invitation expirée</StatePill>
  );
}

function scopeSummary(account: AccountView, projects: ProjectView[]) {
  if (account.role !== "member") return "Tous les projets et la plateforme";
  if (account.grants.length === 0) return "Aucun projet attribué";
  return account.grants
    .map((grant) => {
      const name = projects.find((project) => project.id === grant.projectId)?.name ?? "projet";
      return `${name} (${PROJECT_ROLE_LABEL[grant.role].toLocaleLowerCase("fr")})`;
    })
    .join(", ");
}

/** Why the signed-in account cannot administer this one, or null when it can. */
function lockReason(account: AccountView, manageAdmins: boolean) {
  if (account.role === "owner") return "Le compte propriétaire se gère par la récupération locale.";
  if (account.current) return "Un autre administrateur doit modifier votre propre compte.";
  if (account.role === "admin" && !manageAdmins)
    return "Seul le propriétaire gère les administrateurs.";
  return null;
}

function AccountRow({
  account,
  projects,
  run,
  busy,
}: {
  account: AccountView;
  projects: ProjectView[];
  run: (work: () => Promise<unknown>, done?: string) => void;
  busy: boolean;
}) {
  const { access } = useOwner();
  const [editing, setEditing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const locked = lockReason(account, access.manageAdmins);
  const invite = account.pending ? "Nouveau lien" : "Réinitialiser l’accès";
  return (
    <Row
      title={
        <>
          <span>{account.name}</span>
          <span className={`role-pill ${account.role}`}>{ACCOUNT_ROLE_LABEL[account.role]}</span>
          <AccountStatus account={account} />
          {account.current && <span className="faint small">vous</span>}
        </>
      }
      meta={
        <>
          {account.email && <span className="mono">{account.email} · </span>}
          {account.passkeys} clé{account.passkeys > 1 ? "s" : ""} · {account.sessions} session
          {account.sessions > 1 ? "s" : ""} · {scopeSummary(account, projects)}
          {account.invitationExpiresAt &&
            ` · invitation valable jusqu’au ${timestamp(account.invitationExpiresAt)}`}
        </>
      }
      aside={
        account.role === "owner" ? (
          <span className="faint small">{locked}</span>
        ) : (
          <WithReason reason={locked}>
            <div className="inline-actions">
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !!locked}
                onClick={() => setEditing((v) => !v)}
              >
                <UserPen size={14} /> Modifier
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || !!locked || account.status === "suspended"}
                onClick={() => run(() => reissueInvitation(account, !account.pending))}
              >
                <KeyRound size={14} /> {invite}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || !!locked}
                onClick={() =>
                  run(
                    () =>
                      accountCommand(
                        account,
                        account.status === "active" ? "suspend" : "reactivate",
                      ),
                    account.status === "active" ? "Compte suspendu." : "Compte réactivé.",
                  )
                }
              >
                {account.status === "active" ? <Pause size={14} /> : <Play size={14} />}
                {account.status === "active" ? "Suspendre" : "Réactiver"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || !!locked}
                onClick={() => setConfirmRemove(true)}
              >
                <Trash2 size={14} /> Supprimer
              </Button>
            </div>
          </WithReason>
        )
      }
    >
      {confirmRemove && (
        <div className="callout danger account-remove" role="alert">
          <span>
            Supprimer <b>{account.name}</b> révoque ses clés, ses sessions et ses accès. Le journal
            d’audit conserve son historique. Cette action est définitive.
          </span>
          <div className="inline-actions">
            <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(false)}>
              Annuler
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => run(() => accountCommand(account, "remove"), "Compte supprimé.")}
            >
              Confirmer la suppression
            </Button>
          </div>
        </div>
      )}
      {editing && (
        <AccountForm
          initial={{
            name: account.name,
            email: account.email ?? "",
            role: account.role === "admin" ? "admin" : "member",
            grants: account.grants,
          }}
          projects={projects}
          canAssignAdmin={access.manageAdmins}
          submitLabel="Enregistrer"
          busy={busy}
          onCancel={() => setEditing(false)}
          onSubmit={(draft) =>
            run(async () => {
              await updateAccount(account, draft);
              setEditing(false);
            }, "Compte mis à jour.")
          }
        />
      )}
    </Row>
  );
}

/** Console accounts: who can sign in, with which role, on which projects. */
export function AccountsPanel() {
  const { access } = useOwner();
  const cache = useQueryClient();
  const accounts = useQuery(resource<AccountsView>(ACCOUNTS_QUERY, "/accounts"));
  const projects = useQuery(resource<ProjectView[]>("projects", "/projects"));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Error | null>(null);
  const [message, setMessage] = useState("");
  const [issued, setIssued] = useState<Issued | null>(null);
  const [formKey, setFormKey] = useState(0);

  function run(work: () => Promise<unknown>, done = "") {
    setBusy(true);
    setFailure(null);
    setMessage("");
    void work()
      .then((result) => {
        if (result && typeof result === "object" && "invitation" in result) {
          const { account, invitation } = result as {
            account: AccountView;
            invitation: { ticket: string; expiresAt: string };
          };
          setIssued({ name: account.name, ...invitation });
        }
        if (done) setMessage(done);
        return cache.invalidateQueries({ queryKey: [ACCOUNTS_QUERY] });
      })
      .catch((error: unknown) => {
        if (!isStepUpRequired(error))
          setFailure(error instanceof Error ? error : new Error("L’action n’a pas abouti."));
      })
      .finally(() => setBusy(false));
  }

  const list = accounts.data?.accounts ?? [];
  const count = (role: AccountView["role"]) => list.filter((item) => item.role === role).length;
  return (
    <div className="section-gap">
      <SubHeading
        eyebrow="IDENTITÉ & AUTORISATIONS"
        title="Comptes et accès"
        description="Invitez des personnes, choisissez leur rôle et les projets qu’elles peuvent voir ou modifier."
      />
      <Note>
        <b>Administrateur</b> : pilotage complet de la plateforme et gestion des membres.{" "}
        <b>Membre</b> : uniquement les projets attribués, en lecture ou en contribution. Chaque
        personne se connecte avec sa propre clé d’accès ; aucun mot de passe n’existe.
      </Note>
      {failure && <Failure error={failure} />}
      {message && (
        <p className="success-message" role="status">
          {message}
        </p>
      )}
      {issued && (
        <InvitationLink
          name={issued.name}
          ticket={issued.ticket}
          expiresAt={issued.expiresAt}
          onDismiss={() => setIssued(null)}
        />
      )}
      {accounts.isError ? (
        <Failure error={accounts.error} retry={() => void accounts.refetch()} />
      ) : !accounts.data || !projects.data ? (
        <Loading />
      ) : (
        <>
          <Section
            title="Comptes"
            count={list.length}
            description={`${count("owner")} propriétaire · ${count("admin")} administrateur${count("admin") > 1 ? "s" : ""} · ${count("member")} membre${count("member") > 1 ? "s" : ""}`}
          >
            <Rows label="Comptes">
              {list.map((account) => (
                <AccountRow
                  key={account.id}
                  account={account}
                  projects={projects.data}
                  run={run}
                  busy={busy}
                />
              ))}
            </Rows>
          </Section>
          <Disclosure label="Inviter une personne" defaultOpen={list.length <= 1}>
            <div className="account-create">
              <h3>
                <UserPlus size={16} /> Nouveau compte
              </h3>
              <AccountForm
                key={formKey}
                initial={EMPTY}
                projects={projects.data}
                canAssignAdmin={access.manageAdmins}
                submitLabel="Créer et obtenir le lien d’activation"
                busy={busy}
                onSubmit={(draft) =>
                  run(async () => {
                    const result = await createAccount(draft);
                    setFormKey((value) => value + 1);
                    return result;
                  }, "Compte créé. Transmettez le lien d’activation ci-dessus.")
                }
              />
            </div>
          </Disclosure>
        </>
      )}
    </div>
  );
}
