import type { AccountInvitationView, AccountView, ProjectGrantView } from "@godseye/contracts";
import { api } from "./api";
import { withStepUp } from "./step-up";

/** Account administration calls. Each write confirms a recent passkey once if the server asks. */
function send<T>(title: string, path: string, method: "POST" | "PUT", body: unknown) {
  // One key per user action: the step-up retry replays the same request.
  const key = crypto.randomUUID();
  return withStepUp(title, () =>
    api<T>(path, {
      method,
      headers: { "idempotency-key": key },
      body: JSON.stringify(body),
    }),
  );
}

export interface AccountDraft {
  name: string;
  email: string;
  role: "admin" | "member";
  grants: ProjectGrantView[];
}

const email = (value: string) => (value.trim() ? value.trim() : null);

export function createAccount(draft: AccountDraft) {
  return send<AccountInvitationView>("Créer un compte", "/accounts", "POST", {
    name: draft.name.trim(),
    email: email(draft.email),
    role: draft.role,
    grants: draft.role === "admin" ? [] : draft.grants,
  });
}
export function updateAccount(account: AccountView, draft: AccountDraft) {
  return send<AccountView>("Modifier un compte", `/accounts/${account.id}`, "PUT", {
    name: draft.name.trim(),
    email: email(draft.email),
    role: draft.role,
    grants: draft.role === "admin" ? [] : draft.grants,
    expectedRevision: account.revision,
  });
}
/** Replaces one project's grant on an account, keeping its other grants. */
export function setProjectGrant(
  account: AccountView,
  projectId: string,
  role: ProjectGrantView["role"] | null,
) {
  const grants = account.grants.filter((grant) => grant.projectId !== projectId);
  return updateAccount(account, {
    name: account.name,
    email: account.email ?? "",
    role: "member",
    grants: role ? [...grants, { projectId, role }] : grants,
  });
}
export function reissueInvitation(account: AccountView, resetAccess: boolean) {
  return send<AccountInvitationView>(
    resetAccess ? "Réinitialiser l’accès" : "Nouveau lien d’invitation",
    `/accounts/${account.id}/invitation`,
    "POST",
    { expectedRevision: account.revision, resetAccess },
  );
}
export function accountCommand(account: AccountView, command: "suspend" | "reactivate" | "remove") {
  const titles = {
    suspend: "Suspendre un compte",
    reactivate: "Réactiver un compte",
    remove: "Supprimer un compte",
  } as const;
  return send<AccountView | { removed: true }>(
    titles[command],
    `/accounts/${account.id}/${command}`,
    "POST",
    { expectedRevision: account.revision },
  );
}
export function renameSelf(name: string) {
  return api<AccountView>("/owner/profile", {
    method: "PUT",
    body: JSON.stringify({ name: name.trim() }),
  });
}

/** The activation link; the ticket rides in the fragment, which never reaches a server log. */
export function invitationLink(ticket: string) {
  return `${window.location.origin}/#enroll=${encodeURIComponent(ticket)}`;
}
