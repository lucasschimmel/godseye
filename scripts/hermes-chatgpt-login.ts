/**
 * Owner sign-in for OpenAI "Sign in with ChatGPT" plan usage (subscription billing).
 *
 * Runs on the OWNER'S OWN COMPUTER, never on the server:
 *   bun scripts/hermes-chatgpt-login.ts --host-id urn:uuid:<server host id> --out <path> [--client-id oaiapp_...]
 *
 * PKCE (S256) authorization code flow with a loopback `127.0.0.1` callback (never `localhost`). The
 * first sign-in registers GODSEYE dynamically (`client_id=dynamic_agent_client`, `agent_name_hint`);
 * later sign-ins pass the issued `oaiapp_...` id. `--host-id` is the SERVER's `ext_agent_host_id`
 * (p19-hermes-host-id.sh): the credential is used there, not here. The resulting credential file
 * (mode 0600, never overwritten) is copied to the server and written to OpenBao with
 * `p19-hermes-binding-write.sh --billing subscription --credential-file <path>`. No token is printed.
 * Procedure and limits: docs/development/hermes-subscriptions.md.
 */
import { createHash, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHATGPT_SIGN_IN,
  SubscriptionCredential,
  type SubscriptionCredentialView,
} from "../apps/control-api/src/hermes-subscription-credentials.ts";

const DYNAMIC_CLIENT = "dynamic_agent_client";
const AGENT_NAME = "GODSEYE";
const CALLBACK_PATH = "/auth/callback";
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const HOST_ID = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISSUED_CLIENT = /^oaiapp_[A-Za-z0-9._-]{1,200}$/;

export interface LoginOptions {
  hostId: string;
  out: string;
  clientId?: string;
}
const base64url = (value: Buffer) => value.toString("base64url");

export function parseArguments(argv: string[]): LoginOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const [flag, value] = [argv[index], argv[index + 1]];
    if (!flag || !["--host-id", "--out", "--client-id"].includes(flag) || value === undefined)
      throw new Error(
        "usage: --host-id urn:uuid:<server host id> --out <path> [--client-id oaiapp_...]",
      );
    values.set(flag, value);
  }
  const hostId = values.get("--host-id") ?? "";
  const out = values.get("--out") ?? "";
  const clientId = values.get("--client-id");
  if (!HOST_ID.test(hostId)) throw new Error("--host-id must be the server's urn:uuid host id");
  if (!out) throw new Error("--out <path> is required");
  if (clientId !== undefined && !ISSUED_CLIENT.test(clientId))
    throw new Error("--client-id must be an issued oaiapp_ client id");
  return { hostId, out: resolve(out), ...(clientId ? { clientId } : {}) };
}

export function pkce() {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return {
    verifier,
    challenge,
    state: base64url(randomBytes(24)),
    nonce: base64url(randomBytes(24)),
  };
}

/** The authorize URL: dynamic registration the first time, the issued client id afterwards. */
export function authorizeUrl(
  options: LoginOptions,
  redirectUri: string,
  flow: ReturnType<typeof pkce>,
): string {
  const url = new URL(CHATGPT_SIGN_IN.authorizeUrl);
  const params: Record<string, string> = {
    client_id: options.clientId ?? DYNAMIC_CLIENT,
    ...(options.clientId ? {} : { agent_name_hint: AGENT_NAME }),
    ext_agent_host_id: options.hostId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: CHATGPT_SIGN_IN.scopes.join(" "),
    resource: CHATGPT_SIGN_IN.resource,
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: flow.challenge,
    code_challenge_method: "S256",
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/** Claims of the unverified id_token payload, used only for the subject label and the nonce check. */
function idClaims(idToken: unknown): Record<string, unknown> {
  const payload = typeof idToken === "string" ? idToken.split(".")[1] : undefined;
  if (!payload) throw new Error("The sign-in returned no id_token");
  const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  if (!claims || typeof claims !== "object") throw new Error("The id_token is invalid");
  return claims as Record<string, unknown>;
}

/** Validates a code-exchange reply into the credential document the server binding expects. */
export function credentialFrom(
  reply: Record<string, unknown>,
  options: { clientId: string; hostId: string; nonce: string },
): SubscriptionCredentialView {
  const claims = idClaims(reply.id_token);
  if (claims.nonce !== undefined && claims.nonce !== options.nonce)
    throw new Error("The id_token nonce does not match this sign-in");
  const scopes = typeof reply.scope === "string" ? reply.scope.split(" ").filter(Boolean) : [];
  if (!scopes.includes(CHATGPT_SIGN_IN.requiredScope))
    throw new Error(`The granted scope lacks ${CHATGPT_SIGN_IN.requiredScope}`);
  const parsed = SubscriptionCredential.safeParse({
    clientId: options.clientId,
    extAgentHostId: options.hostId,
    refreshToken: reply.refresh_token,
    subject: typeof claims.sub === "string" ? claims.sub : "",
    scopes,
  });
  if (!parsed.success) throw new Error("The sign-in reply is not a usable plan-usage credential");
  return parsed.data;
}

/** Waits for the single loopback callback; resolves its query parameters. */
function awaitCallback(): Promise<{ redirectUri: string; query: Promise<URLSearchParams> }> {
  return new Promise((ready, refuse) => {
    let settle: (value: URLSearchParams) => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    const query = new Promise<URLSearchParams>((done, reject) => {
      settle = done;
      fail = reject;
    });
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== CALLBACK_PATH) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("GODSEYE: sign-in received. You can close this tab.\n");
      server.close();
      clearTimeout(timer);
      settle(url.searchParams);
    });
    const timer = setTimeout(() => {
      server.close();
      fail(new Error("The sign-in was not completed in time"));
    }, SIGN_IN_TIMEOUT_MS);
    server.once("error", refuse);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      ready({ redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, query });
    });
  });
}

async function exchange(code: string, clientId: string, verifier: string, redirectUri: string) {
  const response = await fetch(CHATGPT_SIGN_IN.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: CHATGPT_SIGN_IN.resource,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body !== "object") {
    const code = body && typeof body === "object" && "error" in body ? String(body.error) : "";
    throw new Error(`The code exchange was refused (HTTP ${response.status} ${code})`.trim());
  }
  return body as Record<string, unknown>;
}

export async function login(options: LoginOptions) {
  const flow = pkce();
  const { redirectUri, query } = await awaitCallback();
  console.log("Open this URL in your browser and sign in with your ChatGPT account:\n");
  console.log(authorizeUrl(options, redirectUri, flow));
  const params = await query;
  if (params.get("state") !== flow.state) throw new Error("The callback state does not match");
  if (params.get("error")) throw new Error(`The sign-in was refused (${params.get("error")})`);
  const code = params.get("code");
  if (!code) throw new Error("The callback carried no authorization code");
  // First registration: OpenAI issues the oaiapp_ client id with the callback.
  const issued = params.get("client_id") ?? options.clientId;
  if (!issued || !ISSUED_CLIENT.test(issued))
    throw new Error("No issued oaiapp_ client id was returned; rerun with --client-id");
  const reply = await exchange(code, issued, flow.verifier, redirectUri);
  const credential = credentialFrom(reply, {
    clientId: issued,
    hostId: options.hostId,
    nonce: flow.nonce,
  });
  await writeFile(options.out, `${JSON.stringify(credential, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  console.log(`\nCredential written to ${options.out} (mode 0600; tokens not printed).`);
  console.log(`Issued client id (reuse with --client-id next time): ${issued}`);
  console.log(
    "Copy it to the server, then run p19-hermes-binding-write.sh --billing subscription.",
  );
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  login(parseArguments(process.argv.slice(2))).catch((error: unknown) => {
    console.error(`hermes-chatgpt-login: ${error instanceof Error ? error.message : "failed"}`);
    process.exit(1);
  });
}
