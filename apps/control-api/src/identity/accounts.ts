import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  AccountCommand,
  type AccountInvitationView,
  type AccountView,
  CreateAccount,
  ReissueInvitation,
  UpdateAccount,
  UpdateProfile,
} from "@godseye/contracts";
import { type Actor, appendAudit, DomainError, fingerprint, write } from "@godseye/core";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, eq, like } from "drizzle-orm";
import { accountEmail, accountView, accountViews, assertProjectsExist } from "./account-views.js";
import {
  type IdentityState,
  INVITATION_PREFIX,
  invitationIdentifier,
  OWNER_DEFAULTS,
  requireFresh,
} from "./shared.js";

type Role = "admin" | "member";
type Command = "suspend" | "reactivate" | "remove";

/** Only the owner administers administrators; administrators administer members. */
function assertManages(actor: Actor, role: Role) {
  const allowed = actor.role === "owner" || (actor.role === "admin" && role === "member");
  if (actor.kind !== "owner" || !allowed)
    throw new DomainError(
      "ACCOUNT_ADMINISTRATION_FORBIDDEN",
      role === "admin"
        ? "Only the owner can administer administrator accounts"
        : "Account administration requires an administrator",
      403,
    );
}

function assertReader(actor: Actor) {
  if (actor.kind !== "owner")
    throw new DomainError(
      "ACCOUNT_ADMINISTRATION_FORBIDDEN",
      "Account administration requires an administrator",
      403,
    );
}

/** The administered member row; the owner and the caller's own account are never targets. */
async function target(tx: DatabaseAccess, state: IdentityState, actor: Actor, id: string) {
  if (id === state.ownerId)
    throw new DomainError(
      "OWNER_ACCOUNT_PROTECTED",
      "The owner account is managed only through local setup and recovery",
      403,
    );
  if (id === actor.id)
    throw new DomainError(
      "SELF_ADMINISTRATION_FORBIDDEN",
      "Another administrator must change your own role or status",
      403,
    );
  const [member] = await tx
    .select()
    .from(schema.consoleMembers)
    .where(eq(schema.consoleMembers.userId, id));
  if (!member) throw new DomainError("NOT_FOUND", "Account not found", 404);
  assertManages(actor, member.role);
  return member;
}

function assertRevision(current: number, expected: number) {
  if (current !== expected)
    throw new DomainError("REVISION_CONFLICT", "Account has changed; reload before saving", 409);
}

/** Replay-safe request receipts: the same key and parameters replay, other parameters conflict. */
async function receipt(tx: DatabaseAccess, actor: Actor, key: string, input: unknown) {
  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(key))
    throw new DomainError("INVALID_IDEMPOTENCY_KEY", "A valid idempotency key is required", 400);
  const id = `account:${key}`;
  const digest = fingerprint({ actor: actor.id, input });
  const [existing] = await tx
    .select()
    .from(schema.ownerReceipts)
    .where(eq(schema.ownerReceipts.id, id));
  if (existing && existing.fingerprint !== digest)
    throw new DomainError("IDEMPOTENCY_CONFLICT", "This key identifies a different request", 409);
  return {
    replay: !!existing,
    record: async (now: Date) => {
      if (!existing)
        await tx.insert(schema.ownerReceipts).values({ id, fingerprint: digest, createdAt: now });
    },
  };
}

/** One live invitation per account: issuing a new one invalidates the previous link. */
async function issueInvitation(tx: DatabaseAccess, userId: string, now: Date) {
  await revokeInvitations(tx, userId);
  const ticket = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + OWNER_DEFAULTS.invitationMs);
  await tx.insert(schema.ownerVerification).values({
    id: randomUUID(),
    identifier: invitationIdentifier(ticket),
    value: userId,
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
  return { ticket, expiresAt: expiresAt.toISOString() };
}
async function revokeInvitations(tx: DatabaseAccess, userId: string) {
  await tx
    .delete(schema.ownerVerification)
    .where(
      and(
        like(schema.ownerVerification.identifier, `${INVITATION_PREFIX}%`),
        eq(schema.ownerVerification.value, userId),
      ),
    );
}
async function revokeCredentials(tx: DatabaseAccess, userId: string, passkeys: boolean) {
  await tx.delete(schema.ownerSession).where(eq(schema.ownerSession.userId, userId));
  if (passkeys) await tx.delete(schema.ownerPasskey).where(eq(schema.ownerPasskey.userId, userId));
  await revokeInvitations(tx, userId);
}
async function replaceGrants(
  tx: DatabaseAccess,
  actor: Actor,
  userId: string,
  grants: readonly { projectId: string; role: "viewer" | "editor" }[],
  now: Date,
) {
  await assertProjectsExist(
    tx,
    grants.map((grant) => grant.projectId),
  );
  await tx
    .delete(schema.consoleProjectGrants)
    .where(eq(schema.consoleProjectGrants.userId, userId));
  if (grants.length)
    await tx
      .insert(schema.consoleProjectGrants)
      .values(grants.map((grant) => ({ ...grant, userId, grantedBy: actor.id, createdAt: now })));
}
async function hasPasskeys(tx: DatabaseAccess, userId: string) {
  const [key] = await tx
    .select({ id: schema.ownerPasskey.id })
    .from(schema.ownerPasskey)
    .where(eq(schema.ownerPasskey.userId, userId))
    .limit(1);
  return !!key;
}

export function createAccountAdministration(state: IdentityState) {
  const view = (tx: DatabaseAccess, actor: Actor, id: string) =>
    accountView(tx, state, state.now(), actor.id, id);
  return {
    async list(actor: Actor): Promise<{ accounts: AccountView[] }> {
      assertReader(actor);
      return { accounts: await accountViews(state.store.db, state, state.now(), actor.id) };
    },

    async create(actor: Actor, input: unknown, key: string): Promise<AccountInvitationView> {
      const data = CreateAccount.parse(input);
      assertManages(actor, data.role);
      requireFresh(actor, state.now());
      // The key determines the account id, so a replay finds the account it already created.
      const id = createHash("sha256")
        .update(`account:${actor.id}:${key}`)
        .digest("hex")
        .slice(0, 32);
      return write(state.store, async (tx) => {
        const request = await receipt(tx, actor, key, { action: "create", data });
        const now = state.now();
        if (request.replay) {
          if (await hasPasskeys(tx, id))
            throw new DomainError("ACCOUNT_ENROLLED", "The account is already activated", 409);
          const invitation = await issueInvitation(tx, id, now);
          return { account: await view(tx, actor, id), invitation };
        }
        await tx.insert(schema.ownerUser).values({
          id,
          name: data.name,
          email: accountEmail(id),
          emailVerified: false,
          createdAt: now,
          updatedAt: now,
        });
        await tx.insert(schema.consoleMembers).values({
          userId: id,
          role: data.role,
          status: "active",
          email: data.email,
          revision: 0,
          createdBy: actor.id,
          createdAt: now,
          updatedAt: now,
        });
        await replaceGrants(tx, actor, id, data.grants, now);
        const invitation = await issueInvitation(tx, id, now);
        await request.record(now);
        await appendAudit(
          tx,
          actor,
          null,
          "account.created",
          `Created ${data.role} account ${id} with ${data.grants.length} project grant(s); invitation issued`,
        );
        return { account: await view(tx, actor, id), invitation };
      });
    },

    async update(actor: Actor, id: string, input: unknown, key: string): Promise<AccountView> {
      const data = UpdateAccount.parse(input);
      requireFresh(actor, state.now());
      return write(state.store, async (tx) => {
        const member = await target(tx, state, actor, id);
        assertManages(actor, data.role);
        const request = await receipt(tx, actor, key, { action: "update", id, data });
        if (request.replay) return view(tx, actor, id);
        assertRevision(member.revision, data.expectedRevision);
        const now = state.now();
        await tx
          .update(schema.ownerUser)
          .set({ name: data.name, updatedAt: now })
          .where(eq(schema.ownerUser.id, id));
        await tx
          .update(schema.consoleMembers)
          .set({
            role: data.role,
            email: data.email,
            revision: member.revision + 1,
            updatedAt: now,
          })
          .where(eq(schema.consoleMembers.userId, id));
        await replaceGrants(tx, actor, id, data.grants, now);
        await request.record(now);
        await appendAudit(
          tx,
          actor,
          null,
          "account.updated",
          `Updated account ${id}: role ${member.role} -> ${data.role}, ${data.grants.length} project grant(s)`,
        );
        return view(tx, actor, id);
      });
    },

    async invitation(
      actor: Actor,
      id: string,
      input: unknown,
      key: string,
    ): Promise<AccountInvitationView> {
      const data = ReissueInvitation.parse(input);
      requireFresh(actor, state.now());
      return write(state.store, async (tx) => {
        const member = await target(tx, state, actor, id);
        const request = await receipt(tx, actor, key, { action: "invitation", id, data });
        const now = state.now();
        const enrolled = await hasPasskeys(tx, id);
        // A replay never resets access a second time; it can only refresh a pending link.
        if (enrolled && (request.replay || !data.resetAccess))
          throw new DomainError(
            "ACCOUNT_ENROLLED",
            "The account already has passkeys; reset its access to issue a new invitation",
            409,
          );
        if (member.status !== "active")
          throw new DomainError("ACCOUNT_SUSPENDED", "Reactivate the account first", 409);
        if (!request.replay) assertRevision(member.revision, data.expectedRevision);
        if (enrolled) await revokeCredentials(tx, id, true);
        const invitation = await issueInvitation(tx, id, now);
        await tx
          .update(schema.consoleMembers)
          .set({ revision: member.revision + 1, updatedAt: now })
          .where(eq(schema.consoleMembers.userId, id));
        await request.record(now);
        await appendAudit(
          tx,
          actor,
          null,
          enrolled ? "account.access.reset" : "account.invitation.issued",
          enrolled
            ? `Revoked every passkey and session of account ${id} and issued a new invitation`
            : `Issued a new invitation for account ${id}; the previous link is invalid`,
        );
        return { account: await view(tx, actor, id), invitation };
      });
    },

    async command(actor: Actor, id: string, command: Command, input: unknown, key: string) {
      const data = AccountCommand.parse(input);
      requireFresh(actor, state.now());
      return write(state.store, async (tx) => {
        const member = await target(tx, state, actor, id);
        const request = await receipt(tx, actor, key, { action: command, id, data });
        if (request.replay) return command === "remove" ? null : view(tx, actor, id);
        assertRevision(member.revision, data.expectedRevision);
        const now = state.now();
        if (command === "remove") {
          await revokeCredentials(tx, id, true);
          await tx.delete(schema.ownerAccount).where(eq(schema.ownerAccount.userId, id));
          await tx.delete(schema.consoleMembers).where(eq(schema.consoleMembers.userId, id));
          await tx.delete(schema.ownerUser).where(eq(schema.ownerUser.id, id));
        } else {
          if (command === "suspend") await revokeCredentials(tx, id, false);
          await tx
            .update(schema.consoleMembers)
            .set({
              status: command === "suspend" ? "suspended" : "active",
              revision: member.revision + 1,
              updatedAt: now,
            })
            .where(eq(schema.consoleMembers.userId, id));
        }
        await request.record(now);
        await appendAudit(
          tx,
          actor,
          null,
          `account.${command === "remove" ? "removed" : command === "suspend" ? "suspended" : "reactivated"}`,
          command === "remove"
            ? `Removed ${member.role} account ${id} with its passkeys, sessions and grants`
            : command === "suspend"
              ? `Suspended account ${id}; its sessions and pending invitation were revoked`
              : `Reactivated account ${id}`,
        );
        return command === "remove" ? null : view(tx, actor, id);
      });
    },

    /** Any account may rename itself; the role and status stay with administrators. */
    async profile(actor: Actor, input: unknown): Promise<AccountView> {
      const data = UpdateProfile.parse(input);
      if (actor.kind === "service")
        throw new DomainError("FORBIDDEN", "Console account required", 403);
      return write(state.store, async (tx) => {
        const now = state.now();
        await tx
          .update(schema.ownerUser)
          .set({ name: data.name, updatedAt: now })
          .where(eq(schema.ownerUser.id, actor.id));
        await appendAudit(
          tx,
          actor,
          null,
          "account.profile.updated",
          `Renamed account ${actor.id}`,
        );
        return view(tx, actor, actor.id);
      });
    },
  };
}
export type AccountAdministration = ReturnType<typeof createAccountAdministration>;
