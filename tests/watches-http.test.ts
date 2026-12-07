import { randomUUID } from "node:crypto";
import {
  type AgentControls,
  CONTROL_API_HEADER,
  CONTROL_API_VERSION,
  type WatchOverviewView,
  type WatchRun,
} from "@godseye/contracts";
import { InfrastructureEngine } from "@godseye/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/control-api/src/app.js";
import { loadConfiguration } from "../apps/control-api/src/config.js";
import { type OwnerAuthFixture, ownerAuthFixture } from "./owner-auth-fixture.js";
import { FakeKnowledge } from "./watches-fakes.js";

const STALE_MS = 3_600_000;

describe("watches and the agent kill switch over the owner API", () => {
  let fixture: OwnerAuthFixture;
  let app: ReturnType<typeof createApp>;
  let headers: Headers;
  let staleHeaders: Headers;
  let knowledge: FakeKnowledge;
  beforeEach(async () => {
    fixture = await ownerAuthFixture();
    knowledge = new FakeKnowledge();
    const infrastructure = new InfrastructureEngine(fixture.store, {
      watches: { knowledge: () => knowledge },
    });
    app = createApp(
      fixture.core,
      loadConfiguration({ GODSEYE_MODE: "local" }),
      fixture.identity,
      infrastructure.foundation,
      undefined,
      infrastructure,
    );
    headers = (await fixture.session()).headers;
    headers.set(CONTROL_API_HEADER, CONTROL_API_VERSION);
    staleHeaders = (await fixture.session(STALE_MS * 2)).headers;
    staleHeaders.set(CONTROL_API_HEADER, CONTROL_API_VERSION);
  });
  afterEach(async () => {
    await fixture.close();
  });
  function request(path: string, method = "GET", body?: unknown, from = headers) {
    const selected = new Headers(from);
    if (method !== "GET") selected.set("idempotency-key", randomUUID());
    return app.request(new URL(`/api/v1${path}`, fixture.origin), {
      method,
      headers: selected,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  const overview = async () => (await (await request("/watches")).json()) as WatchOverviewView;

  it("lists the seeded built-in watches with the kill switch state", async () => {
    const body = await overview();
    expect(body.controls).toMatchObject({ paused: false, revision: 0 });
    expect(body.watches.map((w) => w.key)).toContain("vulnerability-match");
    expect(body.watches).toHaveLength(7);
  });

  it("queues a manual run, refuses a duplicate and pages the runs", async () => {
    const sync = (await overview()).watches.find((w) => w.key === "advisory-sync");
    const path = `/watches/${sync?.id}`;
    const response = await request(`${path}/run`, "POST", { expectedRevision: sync?.revision });
    expect(response.status).toBe(202);
    expect(((await response.json()) as WatchRun).state).toBe("queued");
    const again = await request(`${path}/run`, "POST", { expectedRevision: sync?.revision });
    expect(again.status).toBe(409);
    const page = (await (await request(`${path}/runs`)).json()) as { runs: WatchRun[] };
    expect(page.runs).toHaveLength(1);
  });

  it("requires a fresh passkey to enable a Hermes watch and validates the cron", async () => {
    const triage = (await overview()).watches.find((w) => w.key === "cve-triage");
    const path = `/watches/${triage?.id}`;
    const stale = await request(
      path,
      "POST",
      { expectedRevision: triage?.revision, enabled: true, profileId: randomUUID() },
      staleHeaders,
    );
    expect(stale.status).toBe(403);
    const missing = await request(path, "POST", {
      expectedRevision: triage?.revision,
      enabled: true,
    });
    expect(missing.status).toBe(422);
    const cron = await request(path, "POST", {
      expectedRevision: triage?.revision,
      schedule: "61 * * * *",
    });
    expect([cron.status, ((await cron.json()) as { error: { code: string } }).error.code]).toEqual([
      422,
      "INVALID_CRON",
    ]);
  });

  it("pauses agents without step-up and resumes only with a fresh session", async () => {
    const paused = await request(
      "/agents/controls",
      "POST",
      {
        expectedRevision: 0,
        paused: true,
        reason: "Maintenance",
      },
      staleHeaders,
    );
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as AgentControls).paused).toBe(true);
    const sync = (await overview()).watches.find((w) => w.key === "advisory-sync");
    const refused = await request(`/watches/${sync?.id}/run`, "POST", {
      expectedRevision: sync?.revision,
    });
    expect(refused.status).toBe(409);
    const stale = await request(
      "/agents/controls",
      "POST",
      { expectedRevision: 1, paused: false },
      staleHeaders,
    );
    expect(stale.status).toBe(403);
    const resumed = await request("/agents/controls", "POST", {
      expectedRevision: 1,
      paused: false,
    });
    expect((await resumed.json()) as AgentControls).toMatchObject({ paused: false, revision: 2 });
  });
});
