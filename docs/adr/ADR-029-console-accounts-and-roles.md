# ADR-029: Console accounts, roles and per-project access

Status: **accepted**, 2026-12-10 (owner delegated the design). Implemented in control API `1.27.0`,
migration `0036_console_accounts`.
Extends ADR-004 (authority) and the owner passkey model of `docs/development/owner-access.md`. Does not
change service identities (scoped tokens) or the local recovery path.

## Context

The console had exactly one human identity: the owner, enrolled from the server with
`bun run owner:setup` and signing in with a passkey. The 2026-12-05 audit scored *Accounts and
permissions* at 75 %: nobody else could be given access, nothing could be shared per project, and the
settings page was the owner's own security page. The owner asked for a complete redesign: create
accounts, attach them to projects, let them sign in, and manage all of it from the console.

What must stay:

- **Passkeys only.** No passwords, no e-mail magic links (the server sends no mail), resident keys
  with user verification, 8-hour sessions and a 5-minute fresh step-up for sensitive actions.
- **The owner is unique and recoverable locally.** Losing every console account must never lock the
  owner out; `owner:setup` / `owner:recover` stay the root of trust.
- **Fail closed.** A new principal type must not inherit any route by accident.

## Decision

### Three roles

| Role | Who | Authority |
|------|-----|-----------|
| Owner (*Propriétaire*) | The `owner_identity` singleton | Everything, including administrators. Not editable from the console. |
| Administrator (*Administrateur*) | Delegated operator | Full platform authority (same `Actor` as the owner, `role: "admin"`); manages **members** only. |
| Member (*Membre*) | Collaborator | Only the projects explicitly granted, each as **viewer** (*Lecture*) or **editor** (*Contribution*). |

Administrators have no per-project grants: their scope is the whole platform. Members never see
infrastructure, delivery, data, Hermes, protection, lifecycle, the repository binding, secrets or
notifications.

### Storage

`console_members(user_id, role, status, email, revision, …)` and
`console_project_grants(user_id, project_id, role)` (cascade on member and project deletion).
Authentication objects stay in the Better Auth `owner_*` tables. The owner is never a row in
`console_members`.

### Invitations instead of passwords

Creating an account creates a Better Auth user with a synthetic e-mail (`<id>@accounts.invalid`) and a
single-use invitation ticket (`account-invitation:<sha256>` in `owner_verification`, 72 h). The console
shows the activation link `/#enroll=<ticket>` **once**; the administrator transmits it out of band.
The ticket only registers a first passkey: it is refused once the account has a passkey, for another
account, or for a suspended account. *Réinitialiser l’accès* revokes the account's passkeys and sessions
and issues a new ticket (lost key path for non-owners). Tickets are stored as digests and never written
to the audit log.

### Authorization

- **Core policy**: `Actor.kind` gains `"member"` with `projectRoles`. `assertProjectRead` and
  `assertProjectWrite` replace the owner-only checks on the project read/update paths, environment
  creation/update and operation requests. Project listing filters to granted projects.
- **HTTP gate**: members are checked against an explicit allowlist of operation ids
  (`MEMBER_ENDPOINTS`): own security and profile, project list, project read/lifecycle view/domains
  (viewer), project and environment updates and operations (editor). Every other route answers 403
  before reaching a handler, so new endpoints are platform-only by default.
- **Account administration**: owner manages everyone but itself; administrators manage members only;
  nobody administers their own account from this surface (`SELF_ADMINISTRATION_FORBIDDEN`), and the
  owner is protected (`OWNER_ACCOUNT_PROTECTED`). Every command is revision-fenced, idempotent and
  requires a fresh session; every change is audited (`account.*`).
- **Suspension** blocks sign-in (checked after passkey verification, outside the registration
  transaction) and every existing session (principal re-resolved per request).

### Console

Settings become *Mon compte* (profile, keys, sessions; recovery explanation for the owner),
*Comptes et accès* (owner and administrators), *Secrets et services* and *Notifications* (platform).
Each project gains an *Accès* tab listing granted members and the accounts with full access. The rail,
command palette, shortcuts and project tabs follow the role; platform-only pages show a restricted
state for members. The console only shapes navigation: the API remains the authority.

## Consequences

- The owner can delegate safely and share individual projects without exposing the platform.
- The API surface for members is an allowlist; adding a member capability is an explicit decision in
  `apps/control-api/src/identity/authorization.ts` plus the matching core policy check.
- Members cannot rename repositories, deploy, read data or use Hermes; these remain administrator
  actions until a later ADR scopes them per project.
- Invitation links are bearer secrets for 72 h; they are shown once and only useful before the first
  passkey exists.

## Alternatives considered

- **Passwords or e-mail links**: rejected (weaker than passkeys, and the server has no mail channel).
- **Per-project administrator role**: deferred; *Contribution* covers project metadata, environments
  and operations without delivery or data authority.
- **Reusing service identities for humans**: rejected; tokens are for machines and cannot satisfy
  user verification or step-up.
