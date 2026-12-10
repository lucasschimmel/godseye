import type { AccountView } from "@godseye/contracts";
import { DomainError } from "@godseye/core";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, eq, gt, like } from "drizzle-orm";
import { type IdentityState, INVITATION_PREFIX } from "./shared.js";

/** Synthetic, never-deliverable login email: Better Auth needs a unique value, people do not. */
export const accountEmail = (id: string) => `${id}@accounts.invalid`;

/** Every console account, the owner first, each with its credential counts and grants. */
export async function accountViews(
  tx: DatabaseAccess,
  state: Pick<IdentityState, "ownerId">,
  now: Date,
  currentId: string,
  only?: string,
): Promise<AccountView[]> {
  const users = await tx.select().from(schema.ownerUser);
  const members = await tx.select().from(schema.consoleMembers);
  const grants = await tx.select().from(schema.consoleProjectGrants);
  const passkeys = await tx
    .select({ userId: schema.ownerPasskey.userId })
    .from(schema.ownerPasskey);
  const sessions = await tx
    .select({ userId: schema.ownerSession.userId })
    .from(schema.ownerSession)
    .where(gt(schema.ownerSession.expiresAt, now));
  const invitations = await tx
    .select()
    .from(schema.ownerVerification)
    .where(
      and(
        like(schema.ownerVerification.identifier, `${INVITATION_PREFIX}%`),
        gt(schema.ownerVerification.expiresAt, now),
      ),
    );
  const count = (rows: { userId: string }[], id: string) =>
    rows.filter((row) => row.userId === id).length;
  const views: AccountView[] = [];
  for (const user of users) {
    if (only && user.id !== only) continue;
    const member = members.find((row) => row.userId === user.id);
    const owner = user.id === state.ownerId;
    if (!owner && !member) continue;
    const keyCount = count(passkeys, user.id);
    const expiry = invitations
      .filter((row) => row.value === user.id)
      .map((row) => row.expiresAt.getTime())
      .sort((a, b) => b - a)[0];
    views.push({
      id: user.id,
      name: user.name,
      email: member?.email ?? null,
      role: owner ? "owner" : (member?.role ?? "member"),
      status: member?.status ?? "active",
      pending: keyCount === 0,
      invitationExpiresAt:
        !owner && keyCount === 0 && expiry ? new Date(expiry).toISOString() : null,
      passkeys: keyCount,
      sessions: count(sessions, user.id),
      grants: grants
        .filter((row) => row.userId === user.id)
        .map(({ projectId, role }) => ({ projectId, role }))
        .sort((a, b) => a.projectId.localeCompare(b.projectId)),
      revision: member?.revision ?? 0,
      current: user.id === currentId,
      createdAt: (member?.createdAt ?? user.createdAt).toISOString(),
      updatedAt: (member?.updatedAt ?? user.updatedAt).toISOString(),
    });
  }
  const rank = { owner: 0, admin: 1, member: 2 } as const;
  return views.sort((a, b) => rank[a.role] - rank[b.role] || a.name.localeCompare(b.name, "fr"));
}

export async function accountView(
  tx: DatabaseAccess,
  state: Pick<IdentityState, "ownerId">,
  now: Date,
  currentId: string,
  id: string,
): Promise<AccountView> {
  const [view] = await accountViews(tx, state, now, currentId, id);
  if (!view) throw new DomainError("NOT_FOUND", "Account not found", 404);
  return view;
}

/** Every granted project must exist; unknown ids are refused rather than silently dropped. */
export async function assertProjectsExist(tx: DatabaseAccess, projectIds: readonly string[]) {
  for (const projectId of projectIds) {
    const [project] = await tx
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId));
    if (!project)
      throw new DomainError("PROJECT_NOT_FOUND", "A granted project does not exist", 422);
  }
}
