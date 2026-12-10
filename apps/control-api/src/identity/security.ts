import { DomainError, fingerprint, write } from "@godseye/core";
import { schema } from "@godseye/store";
import { and, eq, gt } from "drizzle-orm";
import type { OwnerAuth } from "./auth-config.js";
import { activePrincipal, principalActor } from "./principals.js";
import { type IdentityState, OWNER_DEFAULTS, requireFresh } from "./shared.js";

/** A valid session of an active console account (owner, administrator or member). */
export async function consoleSession(auth: OwnerAuth, state: IdentityState, headers: Headers) {
  const session = await auth.api.getSession({ headers });
  if (!session || session.session.expiresAt <= state.now()) return null;
  const principal = await activePrincipal(state.store.db, state, session.user.id);
  return principal ? { ...session, principal } : null;
}
export async function consoleActor(auth: OwnerAuth, state: IdentityState, headers: Headers) {
  const session = await consoleSession(auth, state, headers);
  return session ? principalActor(session.principal, session.session) : null;
}

/** Passkeys and sessions of the signed-in account only. */
export async function securityOverview(auth: OwnerAuth, state: IdentityState, headers: Headers) {
  const current = await consoleSession(auth, state, headers);
  if (!current) throw new DomainError("UNAUTHENTICATED", "Authentication is required", 401);
  const userId = current.principal.id;
  const sessions = await state.store.db
    .select()
    .from(schema.ownerSession)
    .where(
      and(eq(schema.ownerSession.userId, userId), gt(schema.ownerSession.expiresAt, state.now())),
    );
  const passkeys = await state.store.db
    .select()
    .from(schema.ownerPasskey)
    .where(eq(schema.ownerPasskey.userId, userId));
  const age = state.now().getTime() - current.session.createdAt.getTime();
  return {
    fresh: age >= 0 && age <= OWNER_DEFAULTS.freshMs,
    sessions: sessions.map(({ id, createdAt, expiresAt }) => ({
      id,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      current: id === current.session.id,
    })),
    passkeys: passkeys.map(({ id, name, createdAt }) => ({
      id,
      name: name ?? "Clé d’accès",
      createdAt: createdAt?.toISOString() ?? null,
    })),
  };
}

/** Revokes one session or passkey of the signed-in account; never another account's objects. */
export async function revokeIdentityObject(
  auth: OwnerAuth,
  state: IdentityState,
  headers: Headers,
  kind: "session" | "passkey",
  id: string,
  key: string,
) {
  const actor = await consoleActor(auth, state, headers);
  requireFresh(actor, state.now());
  const userId = actor?.id ?? "";
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key))
    throw new DomainError("INVALID_IDEMPOTENCY_KEY", "A valid idempotency key is required", 400);
  const digest = fingerprint({ owner: userId, action: `revoke.${kind}`, id });
  return write(state.store, async (tx) => {
    const [existing] = await tx
      .select()
      .from(schema.ownerReceipts)
      .where(eq(schema.ownerReceipts.id, key));
    if (existing) {
      if (existing.fingerprint !== digest)
        throw new DomainError(
          "IDEMPOTENCY_CONFLICT",
          "Request key was used for different parameters",
          409,
        );
      return { revoked: true };
    }
    if (kind === "session") {
      await tx
        .delete(schema.ownerSession)
        .where(and(eq(schema.ownerSession.id, id), eq(schema.ownerSession.userId, userId)));
    } else {
      const rows = await tx
        .select()
        .from(schema.ownerPasskey)
        .where(eq(schema.ownerPasskey.userId, userId));
      if (rows.some((row) => row.id === id) && rows.length <= 1)
        throw new DomainError(
          "LAST_PASSKEY",
          userId === state.ownerId
            ? "The final passkey can only be replaced through local recovery"
            : "The final passkey can only be replaced by an administrator access reset",
          409,
        );
      await tx
        .delete(schema.ownerPasskey)
        .where(and(eq(schema.ownerPasskey.id, id), eq(schema.ownerPasskey.userId, userId)));
    }
    await tx
      .insert(schema.ownerReceipts)
      .values({ id: key, fingerprint: digest, createdAt: state.now() });
    return { revoked: true };
  });
}
