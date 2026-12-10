import {
  CONTROL_API_HEADER,
  CONTROL_API_VERSION,
  PlatformBuildDetail,
  PlatformBuildInsights,
} from "@godseye/contracts";
import {
  InfrastructureEngine,
  type PlatformBuildStarter,
  PlatformBuilds,
  PlatformBuildTriggers,
  verifyAudit,
} from "@godseye/core";
import { openStore, type Store, schema } from "@godseye/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/control-api/src/app.js";
import { loadConfiguration } from "../apps/control-api/src/config.js";
import { JenkinsClient } from "../apps/control-api/src/delivery/jenkins-client.js";
import { JenkinsPlatformBuildStarter } from "../apps/control-api/src/delivery/platform-build-detail.js";
import { type OwnerAuthFixture, ownerAuthFixture } from "./owner-auth-fixture.js";

describe("JenkinsPlatformBuildStarter", () => {
  const starterFor = (request: typeof fetch) =>
    new JenkinsPlatformBuildStarter(
      new JenkinsClient(
        {
          baseUrl: "http://10.20.1.10:8080",
          user: "trigger",
          apiToken: "placeholder",
          jobName: "x",
        },
        request,
      ),
    );
  const crumbResponse = () =>
    new Response(JSON.stringify({ crumbRequestField: "Jenkins-Crumb", crumb: "abc123" }), {
      status: 200,
      headers: { "set-cookie": "JSESSIONID.node0=s1; Path=/; HttpOnly" },
    });

  it("posts the BRANCH parameter with the crumb and the session it is bound to", async () => {
    const posts: { url: string; headers: Headers; body: string }[] = [];
    const starter = starterFor(async (input, init) => {
      if (String(input).endsWith("/crumbIssuer/api/json")) return crumbResponse();
      posts.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: String(init?.body),
      });
      return new Response("", { status: 201 });
    });

    await starter.start("godseye-platform-candidate", "feat/x");

    expect(
      posts.map((p) => [p.url, p.headers.get("jenkins-crumb"), p.headers.get("cookie"), p.body]),
    ).toEqual([
      [
        "http://10.20.1.10:8080/job/godseye-platform-candidate/buildWithParameters",
        "abc123",
        "JSESSIONID.node0=s1",
        "BRANCH=feat%2Fx",
      ],
    ]);
  });

  it("uses the plain build endpoint for the released job", async () => {
    const urls: string[] = [];
    const starter = starterFor(async (input) => {
      urls.push(String(input));
      return String(input).endsWith("/crumbIssuer/api/json")
        ? crumbResponse()
        : new Response("", { status: 201 });
    });

    await starter.start("godseye-platform", null);

    expect(urls.at(-1)).toBe("http://10.20.1.10:8080/job/godseye-platform/build");
  });

  it("reports anything but 201 as a refusal", async () => {
    const starter = starterFor(async (input) =>
      String(input).endsWith("/crumbIssuer/api/json")
        ? crumbResponse()
        : new Response("", { status: 403 }),
    );

    await expect(starter.start("godseye-platform", null)).rejects.toThrow("403");
  });
});

const NOW = new Date("2026-12-10T12:00:00.000Z");
const fresh = {
  id: "owner",
  kind: "owner",
  projectIds: [],
  sessionId: "session",
  authenticatedAt: new Date(NOW.getTime() - 60_000).toISOString(),
} as const;
const stale = { ...fresh, authenticatedAt: new Date(NOW.getTime() - 3_600_000).toISOString() };
const KEY = "trigger-key-0000000001";

class RecordingStarter implements PlatformBuildStarter {
  readonly calls: [string, string | null][] = [];
  fail = false;
  async start(job: string, branch: string | null) {
    this.calls.push([job, branch]);
    if (this.fail) throw new Error("refused");
  }
}

describe("PlatformBuildTriggers", () => {
  let store: Store;
  let starter: RecordingStarter;
  let triggers: PlatformBuildTriggers;
  beforeEach(async () => {
    store = await openStore();
    starter = new RecordingStarter();
    triggers = new PlatformBuildTriggers(
      store,
      new PlatformBuilds({ mode: "server", source: { recentBuilds: async () => [] }, starter }),
      () => NOW,
    );
  });
  afterEach(async () => store.close());

  it("starts the candidate job on develop when no branch is given", async () => {
    const view = await triggers.trigger(fresh, "godseye-platform-candidate", {}, KEY);

    expect([view, starter.calls]).toEqual([
      { job: "godseye-platform-candidate", branch: "develop", requestedAt: NOW.toISOString() },
      [["godseye-platform-candidate", "develop"]],
    ]);
  });

  it("replays an accepted request instead of queueing a second build", async () => {
    await triggers.trigger(fresh, "godseye-platform", {}, KEY);

    await triggers.trigger(fresh, "godseye-platform", {}, KEY);

    expect(starter.calls).toHaveLength(1);
  });

  it("refuses the same key for a different request", async () => {
    await triggers.trigger(fresh, "godseye-platform-candidate", { branch: "develop" }, KEY);

    await expect(
      triggers.trigger(fresh, "godseye-platform-candidate", { branch: "feat/x" }, KEY),
    ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
  });

  it("requires a recent passkey session", async () => {
    await expect(triggers.trigger(stale, "godseye-platform", {}, KEY)).rejects.toMatchObject({
      status: 403,
      code: "STEP_UP_REQUIRED",
    });
  });

  it("refuses a branch on the released job, which always follows main", async () => {
    await expect(
      triggers.trigger(fresh, "godseye-platform", { branch: "feat/x" }, KEY),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("refuses a branch that could escape the ref namespace", async () => {
    await expect(
      triggers.trigger(fresh, "godseye-platform-candidate", { branch: "../main" }, KEY),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("refuses jobs outside the platform jobs", async () => {
    await expect(triggers.trigger(fresh, "godseye-app-build", {}, KEY)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("reports a Jenkins refusal and lets the same key retry", async () => {
    starter.fail = true;
    await expect(triggers.trigger(fresh, "godseye-platform", {}, KEY)).rejects.toMatchObject({
      status: 502,
    });
    starter.fail = false;

    await triggers.trigger(fresh, "godseye-platform", {}, KEY);

    expect(starter.calls).toHaveLength(2);
  });

  it("writes every start and refusal to the verifiable audit chain", async () => {
    starter.fail = true;
    await triggers.trigger(fresh, "godseye-platform", {}, KEY).catch(() => undefined);
    starter.fail = false;
    await triggers.trigger(fresh, "godseye-platform", {}, KEY);

    const actions = (await store.db.select().from(schema.audit)).map((row) => row.action);

    expect([actions, await verifyAudit(store)]).toEqual([
      ["jenkins.build.refused", "jenkins.build.started"],
      true,
    ]);
  });

  it("answers 503 when no build-capable identity is bound", async () => {
    const readOnly = new PlatformBuildTriggers(
      store,
      new PlatformBuilds({ mode: "server", source: { recentBuilds: async () => [] } }),
      () => NOW,
    );

    await expect(readOnly.trigger(fresh, "godseye-platform", {}, KEY)).rejects.toMatchObject({
      status: 503,
    });
  });
});

describe("Jenkins insight routes", () => {
  let fixture: OwnerAuthFixture;
  let headers: Headers;
  const appFor = (platform: PlatformBuilds) =>
    createApp(
      fixture.core,
      loadConfiguration({ GODSEYE_MODE: "local" }),
      fixture.identity,
      undefined,
      undefined,
      new InfrastructureEngine(fixture.store),
      undefined,
      platform,
    );
  const call = (app: ReturnType<typeof createApp>, path: string, init: RequestInit = {}) =>
    app.request(new URL(`/api/v1${path}`, fixture.origin), { headers, ...init });
  beforeEach(async () => {
    fixture = await ownerAuthFixture();
    headers = (await fixture.session()).headers;
    headers.set(CONTROL_API_HEADER, CONTROL_API_VERSION);
  });
  afterEach(async () => fixture.close());

  const connected = () =>
    new PlatformBuilds({
      mode: "server",
      source: {
        recentBuilds: async () => [],
        buildDetail: async () => ({
          stages: { state: "observed", stages: [] },
          tests: { state: "none" },
        }),
      },
    });

  it("serves a contract-valid build drill-down", async () => {
    const response = await call(
      appFor(connected()),
      "/infrastructure/jenkins/jobs/godseye-platform/builds/7",
    );

    expect(PlatformBuildDetail.parse(await response.json())).toMatchObject({ number: 7 });
  });

  it("answers 404 for a malformed build number", async () => {
    const response = await call(
      appFor(connected()),
      "/infrastructure/jenkins/jobs/godseye-platform/builds/007",
    );

    expect(response.status).toBe(404);
  });

  it("serves contract-valid insights", async () => {
    const response = await call(appFor(connected()), "/infrastructure/jenkins/insights");

    expect(PlatformBuildInsights.parse(await response.json())).toMatchObject({
      state: "observed",
      recordedSince: null,
    });
  });

  it("refuses to start a build when no trigger identity is bound", async () => {
    headers.set("idempotency-key", KEY);
    headers.set("content-type", "application/json");

    const response = await call(
      appFor(connected()),
      "/infrastructure/jenkins/jobs/godseye-platform/builds",
      {
        method: "POST",
        body: "{}",
      },
    );

    expect(response.status).toBe(503);
  });

  it("keeps the new routes owner-only", async () => {
    const response = await appFor(connected()).request(
      new URL("/api/v1/infrastructure/jenkins/insights", fixture.origin),
      { headers: { origin: fixture.origin, host: new URL(fixture.origin).host } },
    );

    expect(response.status).toBe(401);
  });
});
