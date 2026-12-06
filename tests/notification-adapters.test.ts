import { randomUUID } from "node:crypto";
import {
  AesGcmSealer,
  InfrastructureEngine,
  type TransportOutcome,
  type WebhookRequest,
  type WebhookTransport,
} from "@godseye/core";
import { schema } from "@godseye/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectInput } from "./helpers.js";
import { type RecoveryFixture, recoveryFixture } from "./recovery-helpers.js";

const ID = "123456789012345678";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz01";
const DISCORD = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;
const CLASSIC = "https://hooks.example.org/services/hook-token-3f9a1c0d77";

describe("notification adapters behind the incident delivery", () => {
  let fixture: RecoveryFixture;
  let engine: InfrastructureEngine;
  let requests: WebhookRequest[];
  let outcome: TransportOutcome;
  let otherProjectId: string;
  beforeEach(async () => {
    fixture = await recoveryFixture();
    requests = [];
    outcome = { kind: "response", status: 200 };
    const transport: WebhookTransport = {
      async post(request) {
        requests.push(request);
        return outcome;
      },
    };
    engine = new InfrastructureEngine(fixture.store, {
      ...fixture.configuration,
      notifications: {
        sealer: new AesGcmSealer("k".repeat(64)),
        transport,
        policy: { backoffMs: 0, sleep: async () => undefined },
      },
    });
    const other = await fixture.core.createProject(
      fixture.freshOwner(),
      { ...projectInput, slug: "autre-projet", name: "Autre projet" },
      randomUUID(),
    );
    otherProjectId = other.id;
  });
  afterEach(async () => {
    await fixture.store.close();
  });
  const add = (kind: "discord" | "webhook", extra: Record<string, unknown> = {}) =>
    engine.notifications.create(
      fixture.freshOwner(),
      { kind, label: `Canal ${kind}`, url: kind === "discord" ? DISCORD : CLASSIC, ...extra },
      randomUUID(),
    );
  async function raiseIncident() {
    await fixture.backup();
    fixture.clock.advance(301_000);
    await engine.incidents.evaluate(fixture.freshOwner(), randomUUID());
    await engine.incidents.deliver();
  }
  const bodies = () =>
    requests.map((request) => JSON.parse(request.body) as Record<string, unknown>);

  it("creates a discord channel that exposes only the host and the id suffix, never the URL", async () => {
    const channel = await add("discord");

    const wire = JSON.stringify(channel);
    expect([channel.kind, channel.host, channel.hint, channel.signed]).toEqual([
      "discord",
      "discord.com",
      ID.slice(-4),
      false,
    ]);
    expect(wire).not.toContain(TOKEN);
  });

  it("keeps the discord URL out of the database in clear and out of the audit trail", async () => {
    await add("discord");

    const rows = await fixture.store.db.select().from(schema.notificationChannels);
    const audit = JSON.stringify(await fixture.store.db.select().from(schema.audit));
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
    expect(audit).not.toContain(TOKEN);
  });

  it("delivers an opened incident to discord as an embed with the project name, confirmed on 2xx", async () => {
    await add("discord");

    await raiseIncident();

    const [embedBody] = bodies();
    const embeds = embedBody?.embeds as { fields: { name: string; value: string }[] }[];
    expect(requests[0]?.url.search).toBe("?wait=true");
    expect(embeds[0]?.fields).toContainEqual(
      expect.objectContaining({ name: "Projet", value: fixture.project.name }),
    );
    const [channel] = (await engine.notifications.overview(fixture.freshOwner())).channels;
    expect(channel?.delivery).toMatchObject({ state: "confirmed", httpStatus: 200 });
  });

  it("keeps the classic webhook payload unchanged next to a discord channel", async () => {
    await add("webhook");
    await add("discord");

    await raiseIncident();

    const classic = requests.find((request) => request.url.hostname === "hooks.example.org");
    expect(JSON.parse(classic?.body ?? "{}")).toMatchObject({
      source: "godseye",
      type: "incident",
      kind: "archive-lag",
    });
  });

  it("sends an incident to a channel bound to its project and to global channels only", async () => {
    await add("discord", { projectId: otherProjectId, label: "Autre" });
    await add("webhook");

    await raiseIncident();

    expect(requests.map((request) => request.url.hostname)).toEqual(["hooks.example.org"]);
  });

  it("sends an incident to the channel bound to that very project", async () => {
    await add("discord", { projectId: fixture.project.id });

    await raiseIncident();

    expect(requests).toHaveLength(1);
  });

  it("reports an incident as failed, not notified, when no channel matches its project", async () => {
    await add("discord", { projectId: otherProjectId });

    await raiseIncident();

    const [incident] = (await engine.incidents.overview(fixture.freshOwner())).incidents;
    expect([incident?.delivery.state, requests.length]).toEqual(["failed", 0]);
  });

  it("refuses to bind a channel to a project that does not exist", async () => {
    const attempt = add("discord", { projectId: randomUUID() });

    await expect(attempt).rejects.toMatchObject({ status: 404 });
  });

  it("announces a manual resolution after a confirmed notification", async () => {
    await add("discord");
    await raiseIncident();
    requests.length = 0;
    const [incident] = (await engine.incidents.overview(fixture.freshOwner())).incidents;

    await engine.incidents.resolve(
      fixture.freshOwner(),
      incident?.id ?? "",
      { expectedRevision: incident?.revision ?? 0 },
      randomUUID(),
    );

    const embeds = bodies()[0]?.embeds as { title: string; color: number }[];
    expect(embeds[0]?.title).toMatch(/^Résolu/);
  });

  it("stays silent on resolution when the opening was never notified", async () => {
    await fixture.backup();
    fixture.clock.advance(301_000);
    await engine.incidents.evaluate(fixture.freshOwner(), randomUUID());
    const [incident] = (await engine.incidents.overview(fixture.freshOwner())).incidents;
    await add("discord");

    await engine.incidents.resolve(
      fixture.freshOwner(),
      incident?.id ?? "",
      { expectedRevision: incident?.revision ?? 0 },
      randomUUID(),
    );

    expect(requests).toHaveLength(0);
  });

  it("does not announce a resolution twice when the same request is replayed", async () => {
    await add("discord");
    await raiseIncident();
    requests.length = 0;
    const [incident] = (await engine.incidents.overview(fixture.freshOwner())).incidents;
    const key = randomUUID();
    const input = { expectedRevision: incident?.revision ?? 0 };

    await engine.incidents.resolve(fixture.freshOwner(), incident?.id ?? "", input, key);
    await engine.incidents.resolve(fixture.freshOwner(), incident?.id ?? "", input, key);

    expect(requests).toHaveLength(1);
  });

  it("sends the arrival test to discord as an information embed and records it as confirmed", async () => {
    const channel = await add("discord");

    const tested = await engine.notifications.test(
      fixture.freshOwner(),
      channel.id,
      { expectedRevision: channel.revision },
      randomUUID(),
    );

    const embeds = bodies()[0]?.embeds as { title: string }[];
    expect([embeds[0]?.title, tested?.test.state]).toEqual(["Test d’arrivée", "confirmed"]);
  });

  it("records a Discord 429 that outlasts the retry bound as RATE_LIMITED, not as a confirmation", async () => {
    const channel = await add("discord");
    outcome = { kind: "response", status: 429, retryAfterMs: 60_000 };

    const tested = await engine.notifications.test(
      fixture.freshOwner(),
      channel.id,
      { expectedRevision: channel.revision },
      randomUUID(),
    );

    expect([tested?.test.state, tested?.test.reason, tested?.test.httpStatus]).toEqual([
      "failed",
      "RATE_LIMITED",
      429,
    ]);
  });

  describe("notify(project, level, title, body)", () => {
    it("reaches the project channel and the global channel but not another project's channel", async () => {
      await add("discord", { projectId: fixture.project.id, label: "Projet" });
      await add("discord", { projectId: otherProjectId, label: "Autre" });
      await add("webhook");

      const result = await engine.notifications.notify(
        fixture.project.id,
        "warning",
        "Déploiement terminé",
        "Version 1.2.3 en ligne.",
      );

      expect(result).toEqual({ state: "notified", confirmed: 2, total: 2 });
    });

    it("sends a project-less message to global channels only", async () => {
      await add("discord", { projectId: fixture.project.id });
      await add("webhook");

      const result = await engine.notifications.notify(null, "info", "Titre", "Texte");

      expect([result.total, requests[0]?.url.hostname]).toEqual([1, "hooks.example.org"]);
    });

    it("reports none when no channel matches, without sending anything", async () => {
      const result = await engine.notifications.notify(fixture.project.id, "info", "T", "B");

      expect([result.state, requests.length]).toEqual(["none", 0]);
    });

    it("strips links and long tokens from the posted text", async () => {
      await add("discord");

      await engine.notifications.notify(
        fixture.project.id,
        "info",
        "Lien",
        `voir ${DISCORD} ${TOKEN}`,
      );

      const wire = requests[0]?.body ?? "";
      expect(wire).not.toContain(TOKEN);
      expect(wire).not.toContain("discord.com/api");
    });

    it("reports failed when the receiver keeps answering 500", async () => {
      await add("discord");
      outcome = { kind: "response", status: 500 };

      const result = await engine.notifications.notify(null, "info", "T", "B");

      expect(result.state).toBe("failed");
    });
  });
});
