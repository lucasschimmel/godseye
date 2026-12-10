import type { AccountAccessView } from "@godseye/contracts";
import type { Actor, ConsoleRole, ProjectRole } from "@godseye/core";
import { type DatabaseAccess, schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import type { IdentityState } from "./shared.js";

/** A console account that may hold a session right now. Suspended or unknown accounts are null. */
export interface Principal {
  id: string;
  name: string;
  role: ConsoleRole;
  projectRoles: Record<string, ProjectRole>;
}

/** Read on every request: suspension, role and grant changes apply to the very next call. */
export async function activePrincipal(
  db: DatabaseAccess,
  state: Pick<IdentityState, "ownerId">,
  userId: string,
): Promise<Principal | null> {
  const [user] = await db.select().from(schema.ownerUser).where(eq(schema.ownerUser.id, userId));
  if (!user) return null;
  if (userId === state.ownerId)
    return { id: userId, name: user.name, role: "owner", projectRoles: {} };
  const [member] = await db
    .select()
    .from(schema.consoleMembers)
    .where(eq(schema.consoleMembers.userId, userId));
  if (member?.status !== "active") return null;
  if (member.role === "admin")
    return { id: userId, name: user.name, role: "admin", projectRoles: {} };
  const grants = await db
    .select()
    .from(schema.consoleProjectGrants)
    .where(eq(schema.consoleProjectGrants.userId, userId));
  return {
    id: userId,
    name: user.name,
    role: "member",
    projectRoles: Object.fromEntries(grants.map((grant) => [grant.projectId, grant.role])),
  };
}

/**
 * Owners and administrators carry full platform authority (`kind: "owner"`); the role keeps them
 * apart for account administration and the audit trail. Members never receive `projectIds`.
 */
export function principalActor(
  principal: Principal,
  session: { id: string; createdAt: Date },
): Actor {
  const base = {
    id: principal.id,
    role: principal.role,
    sessionId: session.id,
    authenticatedAt: session.createdAt.toISOString(),
  };
  return principal.role === "member"
    ? { ...base, kind: "member", projectIds: [], projectRoles: { ...principal.projectRoles } }
    : { ...base, kind: "owner", projectIds: [] };
}

export function principalAccess(principal: Principal): AccountAccessView {
  return {
    role: principal.role,
    platform: principal.role !== "member",
    manageAccounts: principal.role !== "member",
    manageAdmins: principal.role === "owner",
    projects: Object.entries(principal.projectRoles)
      .map(([projectId, role]) => ({ projectId, role }))
      .sort((a, b) => a.projectId.localeCompare(b.projectId)),
  };
}
