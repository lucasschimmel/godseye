import type { NotificationChannelKind } from "@godseye/contracts";
import { discordHint, sendDiscord } from "./notification-discord.js";
import type { NotificationMessage } from "./notification-messages.js";
import {
  type SendPolicy,
  type SendResult,
  sendWebhook,
  type WebhookTransport,
} from "./notification-webhook.js";

export interface AdapterDelivery {
  transport: WebhookTransport;
  policy: SendPolicy;
  now: () => Date;
}
/** The unsealed destination of one channel. It never leaves the process and is never logged. */
export interface ChannelTarget {
  url: string;
  secret: string | null;
}
/**
 * One notification destination type. Incident delivery, rotation alerts, the arrival test and
 * `notify()` all go through this interface and know nothing about a particular service, so adding
 * email, Telegram or WhatsApp means adding one adapter here (plus its kind and URL rule in the
 * contracts and a migration widening the kind constraint) and nothing else.
 *
 * Contract: `deliver` renders the message for its service, sends it with the shared bounded
 * policy (`postBounded`) and reports `confirmed` only for a 2xx answer. It must never copy the
 * target URL, a token or a response body into the message, a log line or the result.
 */
export interface ChannelAdapter {
  readonly kind: NotificationChannelKind;
  /** Non-secret display facts stored in clear: the host and an optional short reference. */
  describe(url: string): { host: string; hint: string | null };
  deliver(
    delivery: AdapterDelivery,
    target: ChannelTarget,
    message: NotificationMessage,
    idempotencyKey: string,
  ): Promise<SendResult>;
}

/** The pre-existing generic channel: the message's stable JSON event, optionally HMAC-signed. */
const webhookAdapter: ChannelAdapter = {
  kind: "webhook",
  describe: (url) => ({ host: new URL(url).hostname, hint: null }),
  deliver: (delivery, target, message, idempotencyKey) =>
    sendWebhook(
      delivery.transport,
      delivery.policy,
      target,
      message.event,
      idempotencyKey,
      delivery.now,
    ),
};
/** A Discord incoming webhook: one embed per message, `?wait=true`, mentions disabled. */
const discordAdapter: ChannelAdapter = {
  kind: "discord",
  describe: (url) => ({ host: new URL(url).hostname, hint: discordHint(url) }),
  deliver: (delivery, target, message) => sendDiscord(delivery, target.url, message),
};

/** Exhaustive over every channel kind: a kind without an adapter does not compile. */
export const CHANNEL_ADAPTERS: Record<NotificationChannelKind, ChannelAdapter> = {
  webhook: webhookAdapter,
  discord: discordAdapter,
};
export function adapterFor(kind: NotificationChannelKind): ChannelAdapter {
  return CHANNEL_ADAPTERS[kind];
}
