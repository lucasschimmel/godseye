import { NOTIFICATION_CHANNEL_KINDS, type NotificationChannelView } from "@godseye/contracts";
import { describe, expect, it } from "vitest";
import { failureLabels } from "../apps/console/src/lib/notification-attempts";
import {
  BINDING_EXPLANATION,
  channelSummary,
  KIND_INFO,
} from "../apps/console/src/lib/notification-kinds";

const attempt = { state: "never", at: null, reason: null, httpStatus: null, attempts: 0 } as const;
const channel = (partial: Partial<NotificationChannelView>): NotificationChannelView => ({
  id: "11111111-1111-4111-8111-111111111111",
  kind: "discord",
  label: "Salon",
  host: "discord.com",
  hint: "5678",
  signed: false,
  projectId: null,
  projectName: null,
  revision: 1,
  test: attempt,
  delivery: attempt,
  createdAt: "2026-11-16T12:00:00.000Z",
  ...partial,
});

describe("notification kind explanations", () => {
  it("explains every channel kind in French", () => {
    for (const kind of NOTIFICATION_CHANNEL_KINDS) expect(KIND_INFO[kind].explanation).toMatch(/ /);
  });

  it("says Discord is confirmed only on a 2xx answer", () => {
    expect(KIND_INFO.discord.explanation).toMatch(/Discord a répondu 2xx/);
  });

  it("says a Discord send may be unknown when the connection breaks after sending", () => {
    expect(KIND_INFO.discord.explanation).toMatch(/« inconnu »[^.]*peut-être été publié/);
  });

  it("does not claim a person read the message", () => {
    expect(KIND_INFO.webhook.explanation).toMatch(/pas qu’une personne a lu/);
  });

  it("tells that the Discord address is a secret that is sealed", () => {
    expect(KIND_INFO.discord.urlHelp).toMatch(/secret.*chiffrée/);
  });

  it("offers a signing secret for the classic webhook only", () => {
    expect([KIND_INFO.webhook.signable, KIND_INFO.discord.signable]).toEqual([true, false]);
  });

  it("explains global versus project-bound channels", () => {
    expect(BINDING_EXPLANATION).toMatch(/lié à un projet.*global/);
  });
});

describe("channel summary", () => {
  it("shows the kind, host and only the last 4 characters of the identifier", () => {
    expect(channelSummary(channel({}))).toBe(
      "Discord · discord.com · identifiant …5678 · tous les projets",
    );
  });

  it("names the bound project", () => {
    expect(channelSummary(channel({ projectName: "Atelier" }))).toMatch(/projet « Atelier »/);
  });

  it("marks a signed classic webhook", () => {
    const text = channelSummary(
      channel({ kind: "webhook", host: "hooks.exemple.org", hint: null, signed: true }),
    );
    expect(text).toBe("Webhook classique · hooks.exemple.org · signé (HMAC) · tous les projets");
  });
});

describe("rate limit wording", () => {
  it("labels the rate-limited failure", () => {
    expect(failureLabels.RATE_LIMITED).toMatch(/limite de débit/);
  });
});
