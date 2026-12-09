import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_PROFILE_SCOPES, AGENT_ROLES, type AgentProfileScope } from "@godseye/contracts";
import { z } from "zod";
import { readPrivateState } from "./hermes-subscription-state.js";

/**
 * OpenAI "Sign in with ChatGPT" plan-usage programme endpoints. The only place they are named; tests
 * replace the token endpoint through an explicit loopback fixture option, never through input.
 */
export const CHATGPT_SIGN_IN = {
  authorizeUrl: "https://auth.openai.com/api/accounts/authorize",
  tokenUrl: "https://auth.openai.com/api/accounts/oauth/token",
  resource: "https://api.openai.com/v1",
  scopes: [
    "openid",
    "profile",
    "email",
    "offline_access",
    "resource.invoke",
    "chatgpt.tokens.use.direct",
  ],
  requiredScope: "chatgpt.tokens.use.direct",
} as const;
/** An access token is refreshed when less than this remains. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const TOKEN_TIMEOUT_MS = 15_000;
/** Refresh errors after which only a new owner sign-in can restore the credential. */
const DEAD_REFRESH_ERRORS = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);
const Material = z
  .string()
  .min(16)
  .max(8192)
  .regex(/^[\x21-\x7e]+$/);
const Scope = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7e]+$/);
export const SubscriptionCredential = z
  .object({
    clientId: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z0-9._:-]+$/),
    extAgentHostId: z
      .string()
      .regex(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    refreshToken: Material,
    subject: z.string().min(1).max(256),
    scopes: z
      .array(Scope)
      .min(1)
      .max(32)
      .refine((scopes) => scopes.includes(CHATGPT_SIGN_IN.requiredScope), {
        message: "The credential lacks the plan-usage scope",
      }),
  })
  .strict();
export type SubscriptionCredentialView = z.infer<typeof SubscriptionCredential>;
export const SubscriptionBinding = z
  .object({
    projectId: z.string().uuid(),
    environmentId: z.string().uuid(),
    role: z.enum(AGENT_ROLES),
    /** Absent means "environment"; "platform" serves only platform profiles (ADR-028). */
    scope: z.enum(AGENT_PROFILE_SCOPES).optional(),
    credential: SubscriptionCredential,
  })
  .strict();
export type HermesSubscriptionBinding = z.infer<typeof SubscriptionBinding>;
export interface SubscriptionScope {
  projectId: string;
  environmentId: string;
  role: string;
  scope?: AgentProfileScope;
}
/** A binding or profile without a scope serves one environment (all written before ADR-028). */
export const scopeOf = (value: { scope?: AgentProfileScope }): AgentProfileScope =>
  value.scope ?? "environment";
/** The owner must sign in to ChatGPT again: the stored credential can no longer be refreshed. */
export class SubscriptionSigninRequired extends Error {
  readonly code = "AGENT_SUBSCRIPTION_SIGNIN_REQUIRED";
  constructor() {
    super("The ChatGPT subscription credential needs a new owner sign-in");
    this.name = "SubscriptionSigninRequired";
  }
}
/** The issued client id is refused (`invalid_client`): a configuration error, not a dead credential. */
export class SubscriptionConfigurationError extends Error {
  readonly code = "AGENT_SUBSCRIPTION_CONFIGURATION";
  constructor() {
    super("The ChatGPT subscription client configuration is refused");
    this.name = "SubscriptionConfigurationError";
  }
}
const LiveState = z
  .object({
    schema: z.literal(1),
    identity: z.string().regex(/^[a-f0-9]{64}$/),
    seed: z.string().regex(/^[a-f0-9]{64}$/),
    refreshToken: Material,
    dead: z.boolean(),
  })
  .strict();
type Live = z.infer<typeof LiveState>;
/** Access tokens are cached at most this long, whatever lifetime the server announces. */
const MAX_CACHED_SECONDS = 3600;
const TokenReply = z.object({
  access_token: Material,
  refresh_token: Material.optional(),
  expires_in: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  scope: z.string().max(2048).optional(),
});
/** Only the rotated refresh token, read before anything else in the reply is validated. */
const RotatedToken = z.object({ refresh_token: Material.optional() });
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
// Environment identities keep their historical form, so existing state files stay valid.
const identityOf = (scope: SubscriptionScope) =>
  digest(
    `${scope.projectId}:${scope.environmentId}:${scope.role}:openai-subscription${
      scopeOf(scope) === "platform" ? ":platform" : ""
    }`,
  );

export interface SubscriptionCredentialOptions {
  bindings: HermesSubscriptionBinding[];
  /** Private control API state directory; one 0600 file per binding identity. */
  stateDirectory: string;
  /** Test-only programmatic option: an explicit http://127.0.0.1:<port>/... token endpoint. */
  fixtureTokenUrl?: string;
  now?: () => number;
}
export interface SubscriptionCredentials {
  supports(scope: SubscriptionScope): boolean;
  /** A short-lived access token only; the refresh token never leaves this module. */
  accessToken(scope: SubscriptionScope): Promise<string>;
}

function tokenEndpoint(fixture: string | undefined) {
  if (fixture === undefined) return CHATGPT_SIGN_IN.tokenUrl;
  const url = new URL(fixture);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Only explicit local ChatGPT token fixtures are accepted");
  return url.toString();
}

/** Makes a rename durable. Windows cannot open a directory for fsync; the server runs on Linux. */
async function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function persist(directory: string, live: Live) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, `hermes-subscription-${live.identity}.json`);
  const temporary = join(directory, `.hermes-subscription-${live.identity}.${randomUUID()}.tmp`);
  try {
    // fsync the file before the rename and the directory after it: a rotated refresh token that a
    // crash loses cannot be recovered without a new owner sign-in.
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(live)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
    await syncDirectory(directory);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readLive(directory: string, identity: string): Promise<Live | undefined> {
  const raw = await readPrivateState(join(directory, `hermes-subscription-${identity}.json`));
  if (raw === undefined) return undefined;
  const parsed = LiveState.safeParse(raw);
  if (!parsed.success || parsed.data.identity !== identity)
    throw new Error("Private ChatGPT subscription state is invalid");
  return parsed.data;
}

/**
 * Live credential per binding: seeded from the binding, rotated on refresh, serialized per identity.
 * Closure factory longer than 50 lines: its nested helpers share the private token cache and the
 * per-identity refresh queue, which must never escape this scope.
 */
export function createSubscriptionCredentials(
  options: SubscriptionCredentialOptions,
): SubscriptionCredentials {
  const bindings = z.array(SubscriptionBinding).max(64).parse(options.bindings);
  const identities = bindings.map(identityOf);
  if (new Set(identities).size !== identities.length)
    throw new Error("Duplicate scoped ChatGPT subscription binding");
  // One sign-in is one rotating token family: two scopes refreshing it would revoke each other.
  const seeds = bindings.map((binding) => digest(binding.credential.refreshToken));
  if (new Set(seeds).size !== seeds.length)
    throw new Error("A ChatGPT sign-in is bound to more than one scope; sign in once per scope");
  const endpoint = tokenEndpoint(options.fixtureTokenUrl);
  const now = options.now ?? Date.now;
  const cached = new Map<string, { token: string; expiresAt: number }>();
  const queues = new Map<string, Promise<unknown>>();
  const bindingFor = (scope: SubscriptionScope) =>
    bindings.find(
      (binding) =>
        binding.projectId === scope.projectId &&
        binding.environmentId === scope.environmentId &&
        binding.role === scope.role &&
        scopeOf(binding) === scopeOf(scope),
    );
  const serialized = <T>(identity: string, work: () => Promise<T>): Promise<T> => {
    const previous = queues.get(identity) ?? Promise.resolve();
    const next = previous.then(work, work);
    queues.set(
      identity,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  };
  /** The live state, reseeded when the binding carries a new owner sign-in. */
  async function current(binding: HermesSubscriptionBinding, identity: string): Promise<Live> {
    const seed = digest(binding.credential.refreshToken);
    const live = await readLive(options.stateDirectory, identity);
    if (live && live.seed === seed) return live;
    const seeded: Live = {
      schema: 1,
      identity,
      seed,
      refreshToken: binding.credential.refreshToken,
      dead: false,
    };
    await persist(options.stateDirectory, seeded);
    cached.delete(identity);
    return seeded;
  }
  async function refresh(binding: HermesSubscriptionBinding, identity: string) {
    const live = await current(binding, identity);
    if (live.dead) throw new SubscriptionSigninRequired();
    const hit = cached.get(identity);
    if (hit && hit.expiresAt - now() > REFRESH_MARGIN_MS) return hit.token;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: binding.credential.clientId,
        refresh_token: live.refreshToken,
        resource: CHATGPT_SIGN_IN.resource,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) return refused(live, body);
    // Refresh tokens rotate on every refresh: the server has already consumed the old one, so the
    // new one is made durable before any other check on the reply can refuse it.
    const rotated = RotatedToken.safeParse(body);
    if (rotated.success && rotated.data.refresh_token)
      await persist(options.stateDirectory, { ...live, refreshToken: rotated.data.refresh_token });
    const reply = TokenReply.safeParse(body);
    if (!reply.success) throw new Error("ChatGPT token endpoint reply is invalid");
    const granted = reply.data.scope?.split(" ");
    if (granted && !granted.includes(CHATGPT_SIGN_IN.requiredScope))
      throw new SubscriptionConfigurationError();
    // Any lifetime is accepted; the cache never trusts it beyond the bounded window.
    const lifetime = Math.min(Math.max(reply.data.expires_in, 0), MAX_CACHED_SECONDS);
    cached.set(identity, { token: reply.data.access_token, expiresAt: now() + lifetime * 1000 });
    return reply.data.access_token;
  }
  async function refused(live: Live, body: unknown): Promise<never> {
    const code =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : undefined;
    if (code === "invalid_client") throw new SubscriptionConfigurationError();
    if (code && DEAD_REFRESH_ERRORS.has(code)) {
      cached.delete(live.identity);
      await persist(options.stateDirectory, { ...live, dead: true });
      throw new SubscriptionSigninRequired();
    }
    throw new Error("ChatGPT token refresh is unavailable");
  }
  return {
    supports: (scope) => !!bindingFor(scope),
    accessToken: async (scope) => {
      const binding = bindingFor(scope);
      if (!binding) throw new Error("No ChatGPT subscription binding for this scope");
      const identity = identityOf(scope);
      return serialized(identity, () => refresh(binding, identity));
    },
  };
}

/** Reads the optional binding file without letting a parse error quote private material. */
export function parseSubscriptionBindings(raw: unknown): HermesSubscriptionBinding[] {
  const parsed = z.array(SubscriptionBinding).max(64).safeParse(raw);
  if (!parsed.success) throw new Error("ChatGPT subscription bindings are invalid");
  return parsed.data;
}
