import { createHmac } from "node:crypto";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { passkey } from "@better-auth/passkey";
import { schema } from "@godseye/store";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { eq } from "drizzle-orm";
import { activePrincipal } from "./principals.js";
import {
  type IdentityState,
  invitationIdentifier,
  OWNER_DEFAULTS,
  requireFresh,
  ticketIdentifier,
} from "./shared.js";

/**
 * Everything browser-facing derives from the single owner origin: the WebAuthn relying party and the
 * cookie names/attributes. An https origin uses a __Host- cookie (Secure, Path=/, no Domain); Better
 * Auth only prepends __Secure-, so its own prefix is disabled and Secure is set explicitly.
 */
export function ownerOriginSettings(origin: string) {
  const url = new URL(origin);
  const secure = url.protocol === "https:";
  return {
    rpID: url.hostname,
    secure,
    cookiePrefix: secure ? "__Host-godseye-owner" : "godseye-owner",
    cookieAttributes: { httpOnly: true, sameSite: "strict", path: "/", secure } as const,
  };
}

/** A session-bound actor for the fresh-authentication check of an active console account. */
function freshnessActor(userId: string, session: { id: string; createdAt: Date }) {
  return {
    id: userId,
    kind: "owner" as const,
    projectIds: [],
    sessionId: session.id,
    authenticatedAt: session.createdAt.toISOString(),
  };
}

/**
 * Built once per store. Accounts are never created through Better Auth: the owner is pre-created
 * locally and other accounts by an administrator. A ticket (owner enrollment or account invitation)
 * or a fresh session of the same active account is the only registration authority.
 */
export function buildOwnerAuth(state: IdentityState) {
  const settings = ownerOriginSettings(state.options.origin);
  const active = (userId: string) => activePrincipal(state.store.fullDb, state, userId);
  const enrolled = async (userId: string) =>
    (
      await state.store.fullDb
        .select({ id: schema.ownerPasskey.id })
        .from(schema.ownerPasskey)
        .where(eq(schema.ownerPasskey.userId, userId))
        .limit(1)
    ).length > 0;
  /** The ticket for `context`: the owner enrollment first, then an account invitation. */
  async function findTicket(
    adapter: {
      findVerificationValue: (id: string) => Promise<{ value: string; expiresAt: Date } | null>;
    },
    context: string,
  ) {
    for (const identifier of [ticketIdentifier(context), invitationIdentifier(context)]) {
      const ticket = await adapter.findVerificationValue(identifier);
      if (ticket) return { identifier, ticket };
    }
    return null;
  }
  return betterAuth({
    baseURL: state.options.origin,
    basePath: OWNER_DEFAULTS.authPath,
    secret: createHmac("sha256", state.options.signingKey)
      .update("godseye-owner-auth-v1")
      .digest("hex"),
    trustedOrigins: [state.options.origin],
    database: drizzleAdapter(state.store.fullDb, {
      provider: "pg",
      schema: schema.ownerAuthSchema,
      transaction: true,
    }),
    emailAndPassword: { enabled: false },
    user: { deleteUser: { enabled: false }, changeEmail: { enabled: false } },
    session: {
      expiresIn: OWNER_DEFAULTS.sessionSeconds,
      disableSessionRefresh: true,
      freshAge: OWNER_DEFAULTS.freshMs / 1000,
      cookieCache: { enabled: false },
    },
    advanced: {
      cookiePrefix: settings.cookiePrefix,
      useSecureCookies: false,
      defaultCookieAttributes: settings.cookieAttributes,
      ipAddress: { disableIpTracking: true },
    },
    verification: { storeIdentifier: "plain" },
    logger: { disabled: true },
    rateLimit: { enabled: false }, // The wrapper enforces a durable local rate limit before reaching any ceremony.
    databaseHooks: {
      user: { create: { before: async () => false } },
      session: {
        create: {
          // No database read here: registration creates its session inside Better Auth's
          // transaction. Account state is checked before each ceremony instead (sign-in
          // verification, registration options, the registration session hook below) and again
          // on every API request.
          before: async (session) => ({ data: session }),
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (!ctx.path.startsWith("/passkey/") || !ctx.path.includes("register")) return;
        const signed = await ctx.getSignedCookie(
          ctx.context.authCookies.sessionToken.name,
          ctx.context.secret,
        );
        const session = signed ? await ctx.context.internalAdapter.findSession(signed) : null;
        if (session) {
          if (session.session.expiresAt <= state.now() || !(await active(session.user.id)))
            throw new APIError("UNAUTHORIZED");
          requireFresh(freshnessActor(session.user.id, session.session), state.now());
        }
        if (ctx.path === "/passkey/verify-registration" && ctx.body?.createSession !== true) {
          throw new APIError("BAD_REQUEST", {
            message: "Atomic session creation is required for enrollment",
          });
        }
      }),
    },
    plugins: [
      passkey({
        rpID: settings.rpID,
        rpName: "G.O.D.S.E.Y.E",
        origin: state.options.origin,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        registration: {
          requireSession: false,
          resolveUser: async ({ ctx, context }) => {
            if (!context || !/^[A-Za-z0-9_-]{43}$/.test(context))
              throw new APIError("UNAUTHORIZED", { message: "Enrollment authority is required" });
            const found = await findTicket(ctx.context.internalAdapter, context);
            const principal = found ? await active(found.ticket.value) : null;
            if (!found || !principal || found.ticket.expiresAt <= state.now())
              throw new APIError("UNAUTHORIZED", {
                message: "Enrollment authority is invalid or expired",
              });
            // An owner-enrollment ticket can only ever enroll the owner, an invitation never can.
            if ((principal.role === "owner") !== found.identifier.startsWith("owner-enrollment:"))
              throw new APIError("UNAUTHORIZED", {
                message: "Enrollment authority is invalid or expired",
              });
            // An invitation activates a new account; it never adds a key to an enrolled one.
            if (principal.role !== "owner" && (await enrolled(principal.id)))
              throw new APIError("UNAUTHORIZED", {
                message: "Enrollment authority is invalid or expired",
              });
            return { id: principal.id, name: principal.name };
          },
          // Runs inside the registration transaction: only transaction-bound adapter reads here.
          // Suspension and removal delete the account's tickets and sessions, so a stale ceremony
          // cannot complete for a disabled account.
          afterVerification: async ({ ctx, context, user }) => {
            if (context) {
              // This consumption joins Better Auth's registration transaction; failure rolls back the passkey and session too.
              const found = await findTicket(ctx.context.internalAdapter, context);
              const ticket = found
                ? await ctx.context.internalAdapter.consumeVerificationValue(found.identifier)
                : null;
              if (!ticket || ticket.value !== user.id || ticket.expiresAt <= state.now())
                throw new APIError("UNAUTHORIZED", {
                  message: "Enrollment authority is invalid or expired",
                });
            } else {
              const signed = await ctx.getSignedCookie(
                ctx.context.authCookies.sessionToken.name,
                ctx.context.secret,
              );
              const session = signed ? await ctx.context.internalAdapter.findSession(signed) : null;
              requireFresh(
                session?.user.id === user.id ? freshnessActor(user.id, session.session) : null,
                state.now(),
              );
            }
            return { userId: user.id };
          },
        },
        authentication: {
          // Outside any transaction, before the session exists: suspended accounts cannot sign in.
          afterVerification: async ({ clientData }) => {
            const [key] = await state.store.fullDb
              .select({ userId: schema.ownerPasskey.userId })
              .from(schema.ownerPasskey)
              .where(eq(schema.ownerPasskey.credentialID, String(clientData.id)));
            if (!key || !(await active(key.userId)))
              throw new APIError("FORBIDDEN", {
                message: "An active console account is required",
              });
          },
        },
      }),
    ],
  });
}
export type OwnerAuth = ReturnType<typeof buildOwnerAuth>;
