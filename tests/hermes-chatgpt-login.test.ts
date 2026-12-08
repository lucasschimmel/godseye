import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  authorizeUrl,
  credentialFrom,
  parseArguments,
  pkce,
} from "../scripts/hermes-chatgpt-login.ts";

const hostId = `urn:uuid:${randomUUID()}`;
const jwt = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

describe("owner ChatGPT sign-in tooling", () => {
  it("requires the server host id and an output path", () => {
    expect(() => parseArguments(["--out", "credential.json"])).toThrow("--host-id");
    expect(() => parseArguments(["--host-id", "host", "--out", "x"])).toThrow("--host-id");
    expect(() => parseArguments(["--host-id", hostId, "--out", "x", "--key", "y"])).toThrow(
      "usage",
    );
    expect(parseArguments(["--host-id", hostId, "--out", "x"]).hostId).toBe(hostId);
  });

  it("builds a PKCE loopback authorize URL with dynamic registration first", () => {
    const flow = pkce();
    const first = new URL(
      authorizeUrl({ hostId, out: "x" }, "http://127.0.0.1:5000/auth/callback", flow),
    );
    expect(first.origin + first.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    const params = Object.fromEntries(first.searchParams);
    expect(params).toMatchObject({
      client_id: "dynamic_agent_client",
      agent_name_hint: "GODSEYE",
      ext_agent_host_id: hostId,
      response_type: "code",
      redirect_uri: "http://127.0.0.1:5000/auth/callback",
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      resource: "https://api.openai.com/v1",
      code_challenge_method: "S256",
      state: flow.state,
      nonce: flow.nonce,
    });
    expect(params.code_challenge).not.toBe(flow.verifier);
    const again = new URL(
      authorizeUrl({ hostId, out: "x", clientId: "oaiapp_fixture" }, "http://127.0.0.1:1/a", flow),
    );
    expect(again.searchParams.get("client_id")).toBe("oaiapp_fixture");
    expect(again.searchParams.has("agent_name_hint")).toBe(false);
  });

  it("keeps only a credential with the plan-usage scope and matching nonce", () => {
    const reply = {
      access_token: "fixture-access-not-stored",
      refresh_token: `fixture-refresh-${"r".repeat(24)}`,
      id_token: jwt({ sub: "user-fixture", nonce: "n1" }),
      scope: "openid offline_access chatgpt.tokens.use.direct",
    };
    const credential = credentialFrom(reply, { clientId: "oaiapp_fixture", hostId, nonce: "n1" });
    expect(credential).toEqual({
      clientId: "oaiapp_fixture",
      extAgentHostId: hostId,
      refreshToken: reply.refresh_token,
      subject: "user-fixture",
      scopes: ["openid", "offline_access", "chatgpt.tokens.use.direct"],
    });
    expect(JSON.stringify(credential)).not.toContain("fixture-access");
    expect(() =>
      credentialFrom({ ...reply, scope: "openid" }, { clientId: "oaiapp_x", hostId, nonce: "n1" }),
    ).toThrow("chatgpt.tokens.use.direct");
    expect(() =>
      credentialFrom(reply, { clientId: "oaiapp_fixture", hostId, nonce: "other" }),
    ).toThrow("nonce");
    expect(() =>
      credentialFrom(
        { ...reply, id_token: jwt({ sub: "user-fixture" }) },
        { clientId: "oaiapp_fixture", hostId, nonce: "n1" },
      ),
    ).toThrow("nonce");
  });
});
