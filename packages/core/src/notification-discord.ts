import { discordWebhookId, type NotificationLevel } from "@godseye/contracts";
import { type NotificationMessage, redact } from "./notification-messages.js";
import {
  postBounded,
  type SendPolicy,
  type SendResult,
  type WebhookTransport,
} from "./notification-webhook.js";

/** Discord's documented message limits; every body this adapter builds stays inside them. */
export const DISCORD_LIMITS = {
  content: 2000,
  embeds: 10,
  title: 256,
  description: 4096,
  fields: 25,
  fieldName: 256,
  fieldValue: 1024,
  footer: 2048,
  /** Sum of every text part across all embeds of one message. */
  embedTotal: 6000,
} as const;
/** Decimal RGB colour per severity. */
export const DISCORD_COLORS: Record<NotificationLevel, number> = {
  critical: 0xe5484d,
  warning: 0xf5a524,
  info: 0x3b82f6,
  success: 0x30a46c,
};
const LEVEL_LABELS: Record<NotificationLevel, string> = {
  critical: "Critique",
  warning: "Avertissement",
  info: "Information",
  success: "Résolu",
};

export interface DiscordEmbed {
  title: string;
  description: string;
  color: number;
  timestamp: string;
  fields: { name: string; value: string; inline: boolean }[];
  footer: { text: string };
}
export interface DiscordBody {
  content?: string;
  embeds: DiscordEmbed[];
  /** An empty `parse` list means no `@everyone`, `@here`, role or user mention can ever ping. */
  allowed_mentions: { parse: never[] };
}

/** Cuts to `max` UTF-16 code units, marking the cut with an ellipsis and never splitting a surrogate pair. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, Math.max(0, max - 1));
  const last = cut.charCodeAt(cut.length - 1);
  return `${last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut}…`;
}

/** The Discord body for one message: a single embed (title, severity colour, project, short text). */
export function discordBody(message: NotificationMessage): DiscordBody {
  const project = message.project ? redact(message.project.name) : null;
  const fields = [
    ...(project ? [{ name: "Projet", value: project }] : []),
    { name: "Niveau", value: LEVEL_LABELS[message.level] },
    ...message.fields,
  ]
    .slice(0, DISCORD_LIMITS.fields)
    .map((field) => ({
      name: truncate(field.name, DISCORD_LIMITS.fieldName),
      value: truncate(field.value, DISCORD_LIMITS.fieldValue) || "—",
      inline: true,
    }));
  const title = truncate(message.title, DISCORD_LIMITS.title);
  const footer = truncate(
    `G.O.D.S.E.Y.E · ${project ?? "tous les projets"}`,
    DISCORD_LIMITS.footer,
  );
  const used =
    title.length +
    footer.length +
    fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  const room = Math.max(0, Math.min(DISCORD_LIMITS.description, DISCORD_LIMITS.embedTotal - used));
  return {
    embeds: [
      {
        title,
        description: truncate(message.body, room),
        color: DISCORD_COLORS[message.level],
        timestamp: message.at,
        fields,
        footer: { text: footer },
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

/** Delivery context shared by every adapter. */
export interface DiscordDelivery {
  transport: WebhookTransport;
  policy: SendPolicy;
}
/**
 * POSTs to the incoming webhook with `?wait=true`, so Discord answers 200 with the created message
 * (a 204 without wait also counts). Only a 2xx confirms. The URL, which carries the secret token,
 * is used for the request and never copied into the body, headers or any result.
 */
export function sendDiscord(
  delivery: DiscordDelivery,
  targetUrl: string,
  message: NotificationMessage,
): Promise<SendResult> {
  const url = new URL(targetUrl);
  url.search = "?wait=true";
  const body = JSON.stringify(discordBody(message));
  return postBounded(delivery.transport, delivery.policy, () => ({
    url,
    body,
    headers: { "content-type": "application/json", "user-agent": "godseye-controller" },
  }));
}
/** Last 4 characters of the webhook id: enough to tell channels apart, useless to an attacker. */
export function discordHint(targetUrl: string): string | null {
  return discordWebhookId(targetUrl)?.slice(-4) ?? null;
}
