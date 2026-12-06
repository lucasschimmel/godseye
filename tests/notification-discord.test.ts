import {
  CreateNotificationChannel,
  discordWebhookId,
  discordWebhookProblem,
} from "@godseye/contracts";
import {
  CHANNEL_ADAPTERS,
  DISCORD_COLORS,
  DISCORD_LIMITS,
  discordBody,
  incidentOpenedMessage,
  type NotificationMessage,
  noticeMessage,
  parseRetryAfter,
  type SendPolicy,
  type TransportOutcome,
  type WebhookRequest,
  type WebhookTransport,
} from "@godseye/core";
import { describe, expect, it } from "vitest";

const ID = "123456789012345678";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz01";
const HOOK = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;
const AT = "2026-11-16T12:00:00.000Z";
const project = { id: "11111111-1111-4111-8111-111111111111", name: "Atelier" };

describe("Discord webhook URL validation", () => {
  it.each([
    ["discord.com", HOOK],
    ["discordapp.com", HOOK.replace("discord.com", "discordapp.com")],
  ])("accepts a webhook on %s", (_host, url) => {
    expect(discordWebhookProblem(url)).toBeNull();
  });

  it.each([
    ["plain http", HOOK.replace("https", "http"), "scheme"],
    ["another host", HOOK.replace("discord.com", "evil.example"), "host"],
    ["a look-alike host", HOOK.replace("discord.com", "discord.com.evil.example"), "host"],
    ["a subdomain", HOOK.replace("discord.com", "ptb.discord.com"), "host"],
    ["credentials", HOOK.replace("https://", "https://user:pw@"), "credentials"],
    ["an explicit port", HOOK.replace("discord.com", "discord.com:8443"), "port"],
    ["a query string", `${HOOK}?wait=true`, "query"],
    ["a fragment", `${HOOK}#x`, "fragment"],
    ["a trailing path", `${HOOK}/slack`, "path"],
    ["a trailing slash", `${HOOK}/`, "path"],
    ["a versioned api path", HOOK.replace("/api/", "/api/v10/"), "path"],
    ["a non numeric id", HOOK.replace(ID, "abcdefghijklmnopqr"), "path"],
    ["a short token", `https://discord.com/api/webhooks/${ID}/short`, "path"],
    ["whitespace inside", `${HOOK} x`, "syntax"],
    ["not a URL", "discord", "syntax"],
  ])("refuses %s", (_name, url, problem) => {
    expect(discordWebhookProblem(url)).toBe(problem);
  });

  it("extracts the webhook id and nothing of the token", () => {
    expect(discordWebhookId(HOOK)).toBe(ID);
  });

  it("is enforced by the create contract for the discord kind only", () => {
    const discord = CreateNotificationChannel.safeParse({
      kind: "discord",
      label: "Salon",
      url: "https://hooks.example.org/x",
    });
    const webhook = CreateNotificationChannel.safeParse({
      kind: "webhook",
      label: "Classique",
      url: "https://hooks.example.org/x",
    });
    expect([discord.success, webhook.success]).toEqual([false, true]);
  });

  it("refuses a signing secret on a discord channel", () => {
    const result = CreateNotificationChannel.safeParse({
      kind: "discord",
      label: "Salon",
      url: HOOK,
      signingSecret: "a-secret-of-sixteen-chars",
    });
    expect(result.success).toBe(false);
  });
});

function scripted(...outcomes: TransportOutcome[]) {
  const requests: WebhookRequest[] = [];
  const transport: WebhookTransport = {
    async post(request) {
      requests.push(request);
      return outcomes[Math.min(requests.length, outcomes.length) - 1] as TransportOutcome;
    },
  };
  return { transport, requests };
}
function policy(sleeps: number[], extra: Partial<SendPolicy> = {}): SendPolicy {
  return {
    maxAttempts: 2,
    backoffMs: 300,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  };
}
const message = (overrides: Partial<NotificationMessage> = {}): NotificationMessage => ({
  ...noticeMessage(project, "warning", "Titre", "Texte court", AT),
  ...overrides,
});
const deliver = (
  transport: WebhookTransport,
  sleeps: number[],
  msg: NotificationMessage = message(),
  extra: Partial<SendPolicy> = {},
) =>
  CHANNEL_ADAPTERS.discord.deliver(
    { transport, policy: policy(sleeps, extra), now: () => new Date(AT) },
    { url: HOOK, secret: null },
    msg,
    "key:1",
  );

describe("Discord message formatting", () => {
  it("builds one embed with title, severity colour, project and short text", () => {
    const body = discordBody(
      message({ level: "critical", title: "Archive en retard", body: "Retard." }),
    );

    expect(body.embeds).toHaveLength(1);
    expect(body.embeds[0]).toMatchObject({
      title: "Archive en retard",
      description: "Retard.",
      color: DISCORD_COLORS.critical,
      timestamp: AT,
    });
    expect(body.embeds[0]?.fields).toContainEqual({
      name: "Projet",
      value: "Atelier",
      inline: true,
    });
  });

  it("uses a different colour per severity", () => {
    const colours = (["critical", "warning", "info", "success"] as const).map(
      (level) => discordBody(message({ level })).embeds[0]?.color,
    );

    expect(new Set(colours).size).toBe(4);
  });

  it("disables every mention so injected text cannot ping @everyone", () => {
    const body = discordBody(message({ body: "@everyone <@123> hello" }));

    expect(body.allowed_mentions).toEqual({ parse: [] });
  });

  it("keeps an oversized body and title inside every Discord limit", () => {
    const huge = message({ title: "T".repeat(5000), body: "b ".repeat(20_000) });

    const body = discordBody(huge);
    const embed = body.embeds[0];
    const total =
      (embed?.title.length ?? 0) +
      (embed?.description.length ?? 0) +
      (embed?.footer.text.length ?? 0) +
      (embed?.fields ?? []).reduce((sum, f) => sum + f.name.length + f.value.length, 0);

    expect(body.embeds.length).toBeLessThanOrEqual(DISCORD_LIMITS.embeds);
    expect(embed?.title.length).toBeLessThanOrEqual(DISCORD_LIMITS.title);
    expect(embed?.description.length).toBeLessThanOrEqual(DISCORD_LIMITS.description);
    expect(total).toBeLessThanOrEqual(DISCORD_LIMITS.embedTotal);
    expect(JSON.stringify(body).length).toBeLessThan(DISCORD_LIMITS.embedTotal * 7);
  });

  it("marks a cut with an ellipsis and does not split an emoji", () => {
    const body = discordBody(message({ body: "😀".repeat(5000) }));

    const text = body.embeds[0]?.description ?? "";
    expect(text.endsWith("…")).toBe(true);
    expect(/[\ud800-\udbff]…$/.test(text)).toBe(false);
  });

  it("states a rotation failure with its own wording and a critical colour", () => {
    const incident = {
      id: "22222222-2222-4222-8222-222222222222",
      key: "k",
      kind: "rotation-failure",
      severity: "critical",
      projectId: project.id,
      environmentId: null,
      allocationId: null,
      subject: "app_rw",
      state: "open",
      muted: false,
      mutedUntil: null,
      resolution: null,
      reason: "ROTATION_OUTCOME_UNKNOWN",
      summary: "Rotation of role app_rw has an uncertain outcome",
      occurrences: 1,
      revision: 1,
      delivery: { state: "pending", attempts: 0, lastAttemptAt: null },
      firstRaisedAt: AT,
      lastRaisedAt: AT,
      acknowledgedAt: null,
      resolvedAt: null,
    } as const;

    const built = incidentOpenedMessage(incident, project);

    expect([built.type, built.title, discordBody(built).embeds[0]?.color]).toEqual([
      "rotation_failure",
      "Échec de rotation de secret",
      DISCORD_COLORS.critical,
    ]);
  });

  const backupIncident = {
    id: "33333333-3333-4333-8333-333333333333",
    key: "archive-lag:cell",
    kind: "archive-lag",
    severity: "warning",
    projectId: project.id,
    environmentId: null,
    allocationId: null,
    subject: null,
    state: "open",
    muted: false,
    mutedUntil: null,
    resolution: null,
    reason: "BACKUP_STATUS_UNKNOWN",
    summary: "No backup schedule record exists; recoverability is unknown",
    occurrences: 3,
    revision: 1,
    delivery: { state: "pending", attempts: 0, lastAttemptAt: null },
    firstRaisedAt: AT,
    lastRaisedAt: AT,
    acknowledgedAt: null,
    resolvedAt: null,
  } as const;

  it("words a known backup cause in French and keeps the recorded summary on the wire", () => {
    const built = incidentOpenedMessage(backupIncident, project);

    expect([built.body.includes("Aucun suivi de sauvegarde"), built.event.summary]).toEqual([
      true,
      "No backup schedule record exists; recoverability is unknown",
    ]);
  });

  it("states the severity once, as the embed level, not again as a field", () => {
    const names = discordBody(
      incidentOpenedMessage(backupIncident, project),
    ).embeds[0]?.fields?.map((field) => field.name);

    expect(names).toEqual(["Projet", "Niveau", "Cause", "Occurrences"]);
  });

  it("falls back to the recorded summary for a cause without a fixed wording", () => {
    const built = incidentOpenedMessage(
      {
        ...backupIncident,
        reason: "ARCHIVE_STALE",
        summary: "Archive is 900s behind the 300s limit",
      },
      project,
    );

    expect(built.body).toBe("Archive is 900s behind the 300s limit");
  });
});

describe("secret non-leakage", () => {
  it("strips links and token-like strings from notice text before any adapter sees them", () => {
    const built = noticeMessage(
      project,
      "info",
      `Voir ${HOOK}`,
      `jeton ${TOKEN} et https://x.example/a?k=1`,
      AT,
    );

    const wire = JSON.stringify([built, discordBody(built)]);
    expect(wire).not.toContain(TOKEN);
    expect(wire).not.toContain("https://");
  });

  it("never copies the webhook URL or token into the body or headers it sends", async () => {
    const { transport, requests } = scripted({ kind: "response", status: 200 });

    await deliver(transport, []);

    const sent = JSON.stringify([requests[0]?.body, requests[0]?.headers]);
    expect(sent).not.toContain(TOKEN);
    expect(sent).not.toContain(ID);
  });

  it("returns only a fixed result shape, never the URL", async () => {
    const { transport } = scripted({ kind: "response", status: 500 });

    const result = await deliver(transport, []);

    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("shows only the host and the last 4 characters of the id", () => {
    expect(CHANNEL_ADAPTERS.discord.describe(HOOK)).toEqual({
      host: "discord.com",
      hint: ID.slice(-4),
    });
  });
});

describe("Discord delivery", () => {
  it("posts to the webhook with wait=true so Discord answers with the message", async () => {
    const { transport, requests } = scripted({ kind: "response", status: 200 });

    await deliver(transport, []);

    const url = requests[0]?.url;
    expect([url?.host, url?.pathname, url?.search]).toEqual([
      "discord.com",
      `/api/webhooks/${ID}/${TOKEN}`,
      "?wait=true",
    ]);
  });

  it.each([200, 204])("confirms on HTTP %i", async (status) => {
    const { transport } = scripted({ kind: "response", status });

    const result = await deliver(transport, []);

    expect([result.state, result.httpStatus]).toEqual(["confirmed", status]);
  });

  it("does not confirm a redirect or a client error", async () => {
    const redirect = await deliver(scripted({ kind: "response", status: 307 }).transport, []);
    const refused = await deliver(scripted({ kind: "response", status: 404 }).transport, []);

    expect([redirect.state, redirect.reason, refused.state, refused.reason]).toEqual([
      "failed",
      "REDIRECT_REFUSED",
      "failed",
      "REJECTED",
    ]);
  });

  it("waits the Retry-After given by a 429 and then confirms", async () => {
    const sleeps: number[] = [];
    const { transport, requests } = scripted(
      { kind: "response", status: 429, retryAfterMs: 700 },
      { kind: "response", status: 200 },
    );

    const result = await deliver(transport, sleeps);

    expect([result.state, result.attempts, requests.length, sleeps]).toEqual([
      "confirmed",
      2,
      2,
      [700],
    ]);
  });

  it("stops as RATE_LIMITED, not unknown, when Retry-After exceeds the bounded wait", async () => {
    const sleeps: number[] = [];
    const { transport, requests } = scripted({
      kind: "response",
      status: 429,
      retryAfterMs: 30_000,
    });

    const result = await deliver(transport, sleeps);

    expect([result.state, result.reason, requests.length, sleeps]).toEqual([
      "failed",
      "RATE_LIMITED",
      1,
      [],
    ]);
  });

  it("stops as RATE_LIMITED after the bounded attempts when 429 keeps coming", async () => {
    const sleeps: number[] = [];
    const { transport, requests } = scripted({ kind: "response", status: 429, retryAfterMs: 100 });

    const result = await deliver(transport, sleeps);

    expect([result.reason, result.attempts, requests.length]).toEqual(["RATE_LIMITED", 2, 2]);
  });

  it("falls back to the policy backoff when a 429 has no Retry-After", async () => {
    const sleeps: number[] = [];
    const { transport } = scripted(
      { kind: "response", status: 429 },
      { kind: "response", status: 204 },
    );

    await deliver(transport, sleeps);

    expect(sleeps).toEqual([300]);
  });

  it("reports unknown when the connection broke after the message may have been sent", async () => {
    const { transport } = scripted({ kind: "error", reason: "TIMED_OUT", sent: true });

    const result = await deliver(transport, []);

    expect(result.state).toBe("unknown");
  });
});

describe("Retry-After parsing", () => {
  it.each([
    ["2", 2000],
    ["0.5", 500],
    ["1.337", 1337],
  ])("reads %s seconds", (value, ms) => {
    expect(parseRetryAfter(value)).toBe(ms);
  });

  it.each([undefined, "", "soon", "-1", "Wed, 21 Oct 2026 07:28:00 GMT"])("ignores %s", (value) => {
    expect(parseRetryAfter(value)).toBeNull();
  });
});
