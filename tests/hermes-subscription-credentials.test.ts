import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHermesProvider } from "../apps/control-api/src/hermes-provider.js";
import {
  createSubscriptionCredentials,
  type HermesSubscriptionBinding,
  parseSubscriptionBindings,
} from "../apps/control-api/src/hermes-subscription-credentials.js";

const scope = { projectId: randomUUID(), environmentId: randomUUID(), role: "operations" as const };
const material = (label: string) => `fixture-${label}-${"r".repeat(24)}`;
const binding = (refreshToken = material("seed")): HermesSubscriptionBinding => ({
  ...scope,
  credential: {
    clientId: "oaiapp_fixture",
    extAgentHostId: `urn:uuid:${randomUUID()}`,
    refreshToken,
    subject: "fixture-subject",
    scopes: ["openid", "offline_access", "chatgpt.tokens.use.direct"],
  },
});
type Reply = { status: number; body: Record<string, unknown>; delayMs?: number };

describe("ChatGPT subscription credential store", () => {
  let server: Server;
  let url: string;
  let directory: string;
  let calls: URLSearchParams[];
  let replies: Reply[];
  let issued = 0;
  const rotate = (): Reply => {
    issued += 1;
    return {
      status: 200,
      body: {
        access_token: material(`access-${issued}`),
        refresh_token: material(`rotated-${issued}`),
        expires_in: 3600,
        token_type: "Bearer",
        scope: "openid offline_access chatgpt.tokens.use.direct",
      },
    };
  };
  beforeEach(async () => {
    calls = [];
    replies = [];
    issued = 0;
    directory = await mkdtemp(join(tmpdir(), "godseye-subscription-"));
    server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => {
        raw += String(chunk);
      });
      request.on("end", () => {
        calls.push(new URLSearchParams(raw));
        const reply = replies.shift() ?? rotate();
        setTimeout(() => {
          response.writeHead(reply.status, { "Content-Type": "application/json" });
          response.end(JSON.stringify(reply.body));
        }, reply.delayMs ?? 0);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/accounts/oauth/token`;
  });
  afterEach(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    await rm(directory, { recursive: true, force: true });
  });
  const store = (bindings = [binding()], now = () => Date.now()) =>
    createSubscriptionCredentials({
      bindings,
      stateDirectory: directory,
      fixtureTokenUrl: url,
      now,
    });
  const liveState = async () => {
    const [file] = (await readdir(directory)).filter((name) => name.endsWith(".json"));
    if (!file) throw new Error("No live state");
    return JSON.parse(await readFile(join(directory, file), "utf8"));
  };

  it("seeds from the binding, refreshes once and persists the rotated token", async () => {
    let clock = Date.now();
    const credentials = store([binding()], () => clock);
    expect(await credentials.accessToken(scope)).toBe(material("access-1"));
    expect(calls[0]?.get("grant_type")).toBe("refresh_token");
    expect(calls[0]?.get("refresh_token")).toBe(material("seed"));
    expect(calls[0]?.get("client_id")).toBe("oaiapp_fixture");
    expect(calls[0]?.get("resource")).toBe("https://api.openai.com/v1");
    expect(calls[0]?.has("scope")).toBe(false);
    expect((await liveState()).refreshToken).toBe(material("rotated-1"));
    // Cached while more than five minutes remain; refreshed with the rotated token afterwards.
    expect(await credentials.accessToken(scope)).toBe(material("access-1"));
    expect(calls).toHaveLength(1);
    clock += 3600_000 - 4 * 60_000;
    expect(await credentials.accessToken(scope)).toBe(material("access-2"));
    expect(calls[1]?.get("refresh_token")).toBe(material("rotated-1"));
    expect((await liveState()).refreshToken).toBe(material("rotated-2"));
    expect((await readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("survives a restart from the rotated state, not the stale binding token", async () => {
    const seeded = binding();
    await store([seeded]).accessToken(scope);
    await store([seeded]).accessToken(scope);
    expect(calls[1]?.get("refresh_token")).toBe(material("rotated-1"));
  });

  it("serializes concurrent refreshes into one token call", async () => {
    replies.push({ ...rotate(), delayMs: 100 });
    const credentials = store();
    const tokens = await Promise.all([1, 2, 3].map(() => credentials.accessToken(scope)));
    expect(new Set(tokens)).toEqual(new Set([material("access-1")]));
    expect(calls).toHaveLength(1);
  });

  it("turns a dead refresh into sign-in required, without retries or token text", async () => {
    replies.push({ status: 400, body: { error: "refresh_token_reused" } });
    const credentials = store();
    const failure = await credentials.accessToken(scope).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "AGENT_SUBSCRIPTION_SIGNIN_REQUIRED" });
    expect(String((failure as Error).message)).not.toContain("fixture-");
    await expect(credentials.accessToken(scope)).rejects.toMatchObject({
      code: "AGENT_SUBSCRIPTION_SIGNIN_REQUIRED",
    });
    expect(calls).toHaveLength(1);
    expect((await liveState()).dead).toBe(true);
    // A new owner sign-in (new binding refresh token) reseeds the live state.
    expect(await store([binding(material("relogin"))]).accessToken(scope)).toBe(
      material("access-1"),
    );
    expect(calls[1]?.get("refresh_token")).toBe(material("relogin"));
  });

  it("reports invalid_client and transient failures without token material", async () => {
    replies.push({ status: 401, body: { error: "invalid_client" } });
    replies.push({ status: 503, body: { error: "server_error" } });
    const credentials = store();
    await expect(credentials.accessToken(scope)).rejects.toMatchObject({
      code: "AGENT_SUBSCRIPTION_CONFIGURATION",
    });
    const transient = await credentials.accessToken(scope).catch((error: unknown) => error);
    expect(String((transient as Error).message)).toBe("ChatGPT token refresh is unavailable");
    expect((await liveState()).dead).toBe(false);
  });

  it("keeps the rotated token even when the rest of the reply is refused", async () => {
    // The server consumed the old refresh token; losing the new one would kill the credential.
    replies.push({
      status: 200,
      body: { access_token: material("access-x"), refresh_token: material("kept"), expires_in: -1 },
    });
    const credentials = store();
    await expect(credentials.accessToken(scope)).rejects.toThrow(
      "ChatGPT token endpoint reply is invalid",
    );
    expect((await liveState()).refreshToken).toBe(material("kept"));
    replies.push({
      status: 200,
      body: {
        access_token: material("access-y"),
        refresh_token: material("kept-2"),
        expires_in: 1,
        scope: "openid",
      },
    });
    await expect(credentials.accessToken(scope)).rejects.toMatchObject({
      code: "AGENT_SUBSCRIPTION_CONFIGURATION",
    });
    expect(calls[1]?.get("refresh_token")).toBe(material("kept"));
    expect((await liveState()).refreshToken).toBe(material("kept-2"));
  });

  it("accepts long access-token lifetimes but caches them for one hour at most", async () => {
    let clock = Date.now();
    replies.push({ ...rotate(), body: { ...rotate().body, expires_in: 864_000 } });
    const credentials = store([binding()], () => clock);
    const first = await credentials.accessToken(scope);
    clock += 3600_000 - 4 * 60_000;
    expect(await credentials.accessToken(scope)).not.toBe(first);
    expect(calls).toHaveLength(2);
  });

  it("refuses one sign-in bound to two scopes", () => {
    const shared = material("shared");
    expect(() =>
      createSubscriptionCredentials({
        bindings: [binding(shared), { ...binding(shared), role: "security" }],
        stateDirectory: directory,
        fixtureTokenUrl: url,
      }),
    ).toThrow("A ChatGPT sign-in is bound to more than one scope");
  });

  it("serves a platform scope only from a sign-in bound as platform (ADR-028)", () => {
    const credentials = store([{ ...binding(), scope: "platform" }]);

    expect([
      credentials.supports({ ...scope, scope: "platform" }),
      credentials.supports(scope),
    ]).toEqual([true, false]);
  });

  it("validates binding documents strictly and refuses foreign fixtures", () => {
    const valid = binding();
    expect(parseSubscriptionBindings([valid])).toHaveLength(1);
    const unscoped = { ...valid, credential: { ...valid.credential, scopes: ["openid"] } };
    expect(() => parseSubscriptionBindings([unscoped])).toThrow(
      "ChatGPT subscription bindings are invalid",
    );
    expect(() => parseSubscriptionBindings([{ ...valid, apiKey: "x" }])).toThrow();
    expect(() =>
      parseSubscriptionBindings([
        { ...valid, credential: { ...valid.credential, extAgentHostId: "host" } },
      ]),
    ).toThrow();
    expect(() =>
      createSubscriptionCredentials({
        bindings: [valid],
        stateDirectory: directory,
        fixtureTokenUrl: "https://auth.example.test/token",
      }),
    ).toThrow("Only explicit local ChatGPT token fixtures are accepted");
  });

  it("lets the provider fail a dead subscription start as a typed observation", async () => {
    replies.push({ status: 400, body: { error: "refresh_token_expired" } });
    const provider = createHermesProvider({ bindings: [], subscriptions: store() });
    const profile = {
      ...scope,
      provider: "openai",
      billing: "subscription",
      model: "gpt-6.2-sol",
      tools: [],
      limits: {
        maxOutputTokens: 64,
        timeoutSeconds: 5,
        maxCostMicros: 1000,
        maxTurns: 1,
        maxRequests: 1,
      },
    } as unknown as Parameters<typeof provider.supports>[0];
    expect(provider.supports(profile)).toBe(true);
    expect(provider.supports({ ...profile, billing: undefined })).toBe(false);
    const observation = await provider.submit(
      {
        taskId: randomUUID(),
        profile,
        input: "x",
        correlationId: randomUUID(),
        providerRunId: null,
        deadline: new Date().toISOString(),
      },
      { signal: new AbortController().signal, assertActive: async () => undefined },
    );
    expect(observation).toEqual({
      state: "failed",
      providerRunId: null,
      stopped: true,
      reason: "AGENT_SUBSCRIPTION_SIGNIN_REQUIRED",
    });
  });
});
