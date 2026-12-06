import { z } from "zod";
import { isPublicHostname } from "./domains.js";

const Id = z.string().uuid();
const Moment = z.string().datetime();
const Revision = z.number().int().positive();

/**
 * Owner notification channel kinds a controller can deliver to. Each kind is one adapter in the
 * controller (`packages/core/src/notification-adapters.ts`); adding a kind means adding its URL
 * validator below, one adapter, and a migration widening the kind constraint. Email, Telegram and
 * WhatsApp are intentionally absent: no adapter or contract exists for them yet.
 */
export const NOTIFICATION_CHANNEL_KINDS = ["webhook", "discord"] as const;
export type NotificationChannelKind = (typeof NOTIFICATION_CHANNEL_KINDS)[number];
/** Severity of a message; each adapter maps it to its own presentation (for example a colour). */
export const NOTIFICATION_LEVELS = ["info", "success", "warning", "critical"] as const;
export type NotificationLevel = (typeof NOTIFICATION_LEVELS)[number];
/** Live (not removed) channels the owner may hold; bounds fan-out and the delivery time budget. */
export const MAX_NOTIFICATION_CHANNELS = 5;
export const MAX_WEBHOOK_URL_LENGTH = 2048;
export const WEBHOOK_SECRET_MIN_LENGTH = 16;
export const WEBHOOK_SECRET_MAX_LENGTH = 200;
/** Only the standard TLS port is reachable; this narrows what a webhook URL can probe. */
export const WEBHOOK_PORT = "443";

/**
 * Why a send did not confirm. These are fixed codes: no remote response text, URL or address is
 * ever stored or returned.
 */
export const NOTIFICATION_FAILURE_REASONS = [
  "TARGET_BLOCKED",
  "DNS_FAILED",
  "CONNECTION_FAILED",
  "TLS_FAILED",
  "TIMED_OUT",
  "REJECTED",
  "RATE_LIMITED",
  "REDIRECT_REFUSED",
  "SERVER_ERROR",
  "NO_CONFIRMATION",
] as const;
/** `never` = not attempted; `confirmed` = the receiver answered 2xx; `unknown` = sent without a usable answer. */
export const NOTIFICATION_RESULT_STATES = ["never", "confirmed", "failed", "unknown"] as const;

export type WebhookUrlProblem = "scheme" | "credentials" | "port" | "host" | "fragment" | "syntax";
/** Pure structural check shared by the contract and the service; DNS-level checks happen at send time. */
export function webhookUrlProblem(value: string): WebhookUrlProblem | null {
  if (value.length > MAX_WEBHOOK_URL_LENGTH || hasControlCharacter(value)) return "syntax";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "syntax";
  }
  if (url.protocol !== "https:") return "scheme";
  if (url.username || url.password) return "credentials";
  if (url.port && url.port !== WEBHOOK_PORT) return "port";
  if (url.hash) return "fragment";
  return isPublicHostname(url.hostname) ? null : "host";
}
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}
export const WebhookUrl = z
  .string()
  .trim()
  .superRefine((value, context) => {
    const problem = webhookUrlProblem(value);
    if (problem)
      context.addIssue({
        code: "custom",
        message: `A public https webhook URL on port 443 is required (${problem})`,
      });
  });

/** Hosts Discord serves incoming webhooks from. Anything else, including subdomains, is refused. */
export const DISCORD_WEBHOOK_HOSTS = ["discord.com", "discordapp.com"] as const;
const DISCORD_PATH = /^\/api\/webhooks\/(\d{17,20})\/([A-Za-z0-9_-]{60,80})$/;
export type DiscordWebhookProblem =
  | "scheme"
  | "credentials"
  | "port"
  | "host"
  | "fragment"
  | "query"
  | "path"
  | "syntax";
/**
 * Strict structural check for a Discord incoming webhook: exactly
 * `https://discord.com|discordapp.com/api/webhooks/<id>/<token>` and nothing else (no query, no
 * fragment, no port, no credentials, no extra path). The delivery adapter appends `?wait=true`.
 */
export function discordWebhookProblem(value: string): DiscordWebhookProblem | null {
  if (value.length > MAX_WEBHOOK_URL_LENGTH || hasControlCharacter(value)) return "syntax";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "syntax";
  }
  if (url.protocol !== "https:") return "scheme";
  if (url.username || url.password) return "credentials";
  if (url.port) return "port";
  if (!(DISCORD_WEBHOOK_HOSTS as readonly string[]).includes(url.hostname)) return "host";
  if (url.hash || value.includes("#")) return "fragment";
  if (url.search || value.includes("?")) return "query";
  return DISCORD_PATH.test(url.pathname) ? null : "path";
}
/** The webhook id of a URL that already passed `discordWebhookProblem`; null otherwise. */
export function discordWebhookId(value: string): string | null {
  try {
    return DISCORD_PATH.exec(new URL(value).pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}
/** Structural URL check per kind; the single place a new kind registers its URL rule. */
export const NOTIFICATION_URL_PROBLEMS: Record<
  NotificationChannelKind,
  (value: string) => string | null
> = {
  webhook: webhookUrlProblem,
  discord: discordWebhookProblem,
};
const URL_MESSAGES: Record<NotificationChannelKind, string> = {
  webhook: "A public https webhook URL on port 443 is required",
  discord:
    "A Discord webhook URL is required: https://discord.com/api/webhooks/<id>/<token>, with nothing after the token",
};

export const CreateNotificationChannel = z
  .object({
    kind: z.enum(NOTIFICATION_CHANNEL_KINDS),
    label: z.string().trim().min(1).max(60),
    url: z.string().trim(),
    /** Optional HMAC key the receiver can verify (generic webhook only); sealed at rest and never returned. */
    signingSecret: z
      .string()
      .min(WEBHOOK_SECRET_MIN_LENGTH)
      .max(WEBHOOK_SECRET_MAX_LENGTH)
      .regex(/^[!-~]+$/)
      .optional(),
    /** Bind the channel to one project so it receives only that project's messages; omit for a global channel. */
    projectId: Id.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const problem = NOTIFICATION_URL_PROBLEMS[value.kind](value.url);
    if (problem)
      context.addIssue({
        code: "custom",
        path: ["url"],
        message: `${URL_MESSAGES[value.kind]} (${problem})`,
      });
    if (value.kind !== "webhook" && value.signingSecret !== undefined)
      context.addIssue({
        code: "custom",
        path: ["signingSecret"],
        message: "A signing secret applies to generic webhook channels only",
      });
  });
export const TestNotificationChannel = z.object({ expectedRevision: Revision }).strict();
export const RemoveNotificationChannel = TestNotificationChannel;
export type CreateNotificationChannelInput = z.input<typeof CreateNotificationChannel>;
export type TestNotificationChannelInput = z.infer<typeof TestNotificationChannel>;
export type RemoveNotificationChannelInput = z.infer<typeof RemoveNotificationChannel>;

export const NotificationAttempt = z
  .object({
    state: z.enum(NOTIFICATION_RESULT_STATES),
    at: Moment.nullable(),
    reason: z.enum(NOTIFICATION_FAILURE_REASONS).nullable(),
    /** HTTP status of the final response when one was received. */
    httpStatus: z.number().int().min(100).max(599).nullable(),
    attempts: z.number().int().min(0).max(5),
  })
  .strict();
export type NotificationAttemptView = z.infer<typeof NotificationAttempt>;

export const NotificationChannel = z
  .object({
    id: Id,
    kind: z.enum(NOTIFICATION_CHANNEL_KINDS),
    label: z.string().max(60),
    /** Display host only. The full URL, its path and any token never leave the controller. */
    host: z.string().max(253),
    /** Non-secret reference (last 4 characters of the Discord webhook id) to tell two channels on one host apart. */
    hint: z.string().max(8).nullable(),
    signed: z.boolean(),
    /** Null for a global channel, which receives every project's messages. */
    projectId: Id.nullable(),
    projectName: z.string().max(200).nullable(),
    revision: Revision,
    /** Latest arrival test requested from the console. */
    test: NotificationAttempt,
    /** Latest message delivery (incident opened or resolved, rotation failure, notice) that used this channel. */
    delivery: NotificationAttempt,
    createdAt: Moment,
  })
  .strict();
export type NotificationChannelView = z.infer<typeof NotificationChannel>;

export const NotificationChannelOverview = z
  .object({
    /** `unavailable` = this controller has no sealing material, so channels cannot be stored. */
    adapter: z.enum(["available", "unavailable"]),
    kinds: z.array(z.enum(NOTIFICATION_CHANNEL_KINDS)).max(8),
    limit: z.number().int().positive(),
    channels: z.array(NotificationChannel).max(MAX_NOTIFICATION_CHANNELS),
  })
  .strict();
export type NotificationChannelOverviewView = z.infer<typeof NotificationChannelOverview>;
