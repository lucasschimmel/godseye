import { createHash, randomUUID } from "node:crypto";
import {
  CreateNotificationChannel,
  type CreateNotificationChannelInput,
  MAX_NOTIFICATION_CHANNELS,
  NOTIFICATION_CHANNEL_KINDS,
  type NotificationChannelOverviewView,
  type NotificationLevel,
  RemoveNotificationChannel,
  type RemoveNotificationChannelInput,
  TestNotificationChannel,
  type TestNotificationChannelInput,
} from "@godseye/contracts";
import { type DatabaseAccess, type Store, schema } from "@godseye/store";
import { and, asc, eq } from "drizzle-orm";
import { DomainError, parseInput } from "./errors.js";
import { assertFresh, foundationState, recordRequest, requestFor } from "./foundation-data.js";
import type { IncidentNotifier } from "./incidents-state.js";
import { appendAudit, write } from "./journal.js";
import { adapterFor, type ChannelTarget } from "./notification-adapters.js";
import {
  arrivalTestMessage,
  incidentOpenedMessage,
  incidentResolvedMessage,
  type NotificationMessage,
  noticeMessage,
} from "./notification-messages.js";
import { type ChannelRow, channelView, projectOf, routeChannels } from "./notification-routing.js";
import type { SecretSealer } from "./notification-seal.js";
import {
  DEFAULT_SEND_POLICY,
  httpsTransport,
  type SendPolicy,
  type SendResult,
  type WebhookTransport,
} from "./notification-webhook.js";
import { type Actor, assertOwner } from "./policy.js";

export interface NotificationChannelOptions {
  now: () => Date;
  /** Without sealing material channels cannot be stored, and the adapter reports `unavailable`. */
  sealer?: SecretSealer | undefined;
  transport?: WebhookTransport | undefined;
  policy?: Partial<SendPolicy> | undefined;
}
export interface NotifyResult {
  /** `notified` only when at least one channel answered 2xx; `none` when no channel matched. */
  state: "notified" | "failed" | "unknown" | "none";
  confirmed: number;
  total: number;
}

/**
 * Owner notification channels. Each channel has a kind (`webhook`, `discord`, ...) served by an
 * adapter; this engine only stores channels, routes messages and records honest results, so a
 * new destination type never touches incident delivery. The URL, which usually embeds a token,
 * and the optional signing secret are sealed before they reach the database and are never logged,
 * audited or returned. Creating, testing and removing a channel need a fresh owner passkey
 * session. `confirmed` is reported only when the receiver answered 2xx.
 */
export class NotificationChannelEngine {
  private readonly testing = new Set<string>();
  private readonly transport: WebhookTransport;
  private readonly policy: SendPolicy;
  constructor(
    private readonly store: Store,
    private readonly options: NotificationChannelOptions,
  ) {
    this.transport = options.transport ?? httpsTransport();
    this.policy = { ...DEFAULT_SEND_POLICY, ...options.policy };
  }
  private get fresh() {
    return foundationState(this.store, { now: this.options.now });
  }
  private sealer(): SecretSealer {
    if (!this.options.sealer)
      throw new DomainError(
        "CAPABILITY_UNAVAILABLE",
        "Notification channels cannot be stored without sealing material",
        503,
      );
    return this.options.sealer;
  }
  private async live(db: DatabaseAccess) {
    return db
      .select()
      .from(schema.notificationChannels)
      .where(eq(schema.notificationChannels.state, "active"))
      .orderBy(asc(schema.notificationChannels.createdAt), asc(schema.notificationChannels.id));
  }
  private async row(db: DatabaseAccess, id: string) {
    const [row] = await db
      .select()
      .from(schema.notificationChannels)
      .where(
        and(
          eq(schema.notificationChannels.id, id),
          eq(schema.notificationChannels.state, "active"),
        ),
      );
    if (!row) throw new DomainError("NOT_FOUND", "Notification channel not found", 404);
    return row;
  }
  private target(row: ChannelRow): ChannelTarget {
    return JSON.parse(this.sealer().open(row.sealedTarget, row.id)) as ChannelTarget;
  }

  async overview(actor: Actor): Promise<NotificationChannelOverviewView> {
    assertOwner(actor);
    const rows = await this.live(this.store.db);
    return {
      adapter: this.options.sealer ? "available" : "unavailable",
      kinds: [...NOTIFICATION_CHANNEL_KINDS],
      limit: MAX_NOTIFICATION_CHANNELS,
      channels: await Promise.all(rows.map((row) => channelView(this.store.db, row))),
    };
  }
  /** True when the adapter can seal/open targets and at least one channel is live. */
  async configured(): Promise<boolean> {
    if (!this.options.sealer) return false;
    return (await this.live(this.store.db)).length > 0;
  }

  async create(actor: Actor, input: CreateNotificationChannelInput, key: string) {
    assertFresh(actor, this.fresh);
    const sealer = this.sealer();
    const data = parseInput(CreateNotificationChannel, input);
    const shown = adapterFor(data.kind).describe(data.url);
    return write(this.store, async (tx) => {
      // The request fingerprint never contains the URL or secret, only a digest of them.
      const secretDigest = createHash("sha256")
        .update(`${data.url}\n${data.signingSecret ?? ""}`)
        .digest("hex");
      const request = await requestFor(tx, actor, key, "notification.channel.create", {
        kind: data.kind,
        label: data.label,
        projectId: data.projectId ?? null,
        secretDigest,
      });
      if (request.existing) return channelView(tx, await this.row(tx, request.existing.resourceId));
      if (data.projectId && !(await projectOf(tx, data.projectId)))
        throw new DomainError("NOT_FOUND", "Project not found", 404);
      const live = await this.live(tx);
      if (live.length >= MAX_NOTIFICATION_CHANNELS)
        throw new DomainError(
          "NOTIFICATION_CHANNEL_LIMIT",
          `At most ${MAX_NOTIFICATION_CHANNELS} notification channels are allowed`,
          409,
        );
      const now = this.options.now();
      const id = randomUUID();
      const target: ChannelTarget = { url: data.url, secret: data.signingSecret ?? null };
      const row: ChannelRow = {
        id,
        kind: data.kind,
        label: data.label,
        host: shown.host,
        hint: shown.hint,
        projectId: data.projectId ?? null,
        signed: target.secret !== null,
        sealedTarget: sealer.seal(JSON.stringify(target), id),
        state: "active",
        revision: 1,
        testState: "never",
        testAt: null,
        testReason: null,
        testHttpStatus: null,
        testAttempts: 0,
        deliveryState: "never",
        deliveryAt: null,
        deliveryReason: null,
        deliveryHttpStatus: null,
        deliveryAttempts: 0,
        createdAt: now,
        updatedAt: now,
        removedAt: null,
      };
      await tx.insert(schema.notificationChannels).values(row);
      await recordRequest(tx, this.fresh, key, request.digest, id, "notification.channel.create");
      await appendAudit(
        tx,
        actor,
        row.projectId,
        "notification.channel.created",
        `${row.kind} channel ${id} on host ${row.host}`,
      );
      return channelView(tx, row);
    });
  }

  async remove(actor: Actor, id: string, input: RemoveNotificationChannelInput, key: string) {
    assertFresh(actor, this.fresh);
    const data = parseInput(RemoveNotificationChannel, input);
    return write(this.store, async (tx) => {
      const kind = "notification.channel.remove";
      const request = await requestFor(tx, actor, key, kind, { id, data });
      if (request.existing) return channelView(tx, await this.any(tx, id));
      const row = await this.row(tx, id);
      if (row.revision !== data.expectedRevision)
        throw new DomainError("REVISION_CONFLICT", "Notification channel changed", 409);
      const now = this.options.now();
      const next = {
        state: "removed" as const,
        // The sealed target is destroyed with the channel; only the placeholder remains.
        sealedTarget: "removed",
        revision: row.revision + 1,
        removedAt: now,
        updatedAt: now,
      };
      await tx
        .update(schema.notificationChannels)
        .set(next)
        .where(eq(schema.notificationChannels.id, id));
      await recordRequest(tx, this.fresh, key, request.digest, id, kind);
      await appendAudit(tx, actor, row.projectId, "notification.channel.removed", `Channel ${id}`);
      return channelView(tx, { ...row, ...next });
    });
  }
  private async any(db: DatabaseAccess, id: string) {
    const [row] = await db
      .select()
      .from(schema.notificationChannels)
      .where(eq(schema.notificationChannels.id, id));
    if (!row) throw new DomainError("NOT_FOUND", "Notification channel not found", 404);
    return row;
  }

  /**
   * Sends one real arrival-test message and stores the honest result. A replay of the same
   * idempotency key returns the stored channel and never sends again.
   */
  async test(actor: Actor, id: string, input: TestNotificationChannelInput, key: string) {
    assertFresh(actor, this.fresh);
    const data = parseInput(TestNotificationChannel, input);
    const kind = "notification.channel.test";
    this.sealer();
    let held = false;
    try {
      const start = await write(this.store, async (tx) => {
        const request = await requestFor(tx, actor, key, kind, { id, data });
        if (request.existing) return { replay: await channelView(tx, await this.any(tx, id)) };
        const row = await this.row(tx, id);
        if (row.revision !== data.expectedRevision)
          throw new DomainError("REVISION_CONFLICT", "Notification channel changed", 409);
        if (this.testing.has(id))
          throw new DomainError("NOTIFICATION_TEST_BUSY", "A test is already running", 409);
        await recordRequest(tx, this.fresh, key, request.digest, id, kind);
        this.testing.add(id);
        held = true;
        return { row, project: await projectOf(tx, row.projectId) };
      });
      if ("replay" in start) return start.replay;
      const message = arrivalTestMessage(
        { id, label: start.row.label },
        start.project,
        this.options.now().toISOString(),
      );
      const result = await this.deliver(start.row, message, `test:${randomUUID()}`);
      return await this.record(actor, id, "test", result);
    } finally {
      if (held) this.testing.delete(id);
    }
  }

  /** One send through the channel's adapter. Any unsealing or transport fault is "not proven". */
  private async deliver(
    row: ChannelRow,
    message: NotificationMessage,
    idempotencyKey: string,
  ): Promise<SendResult> {
    try {
      return await adapterFor(row.kind).deliver(
        { transport: this.transport, policy: this.policy, now: this.options.now },
        this.target(row),
        message,
        idempotencyKey,
      );
    } catch {
      // Unsealing or an unexpected transport fault: the send is not proven either way.
      return { state: "failed", reason: "NO_CONFIRMATION", httpStatus: null, attempts: 0 };
    }
  }
  private async record(
    actor: Actor | null,
    id: string,
    purpose: "test" | "delivery",
    result: SendResult,
  ) {
    return write(this.store, async (tx) => {
      const now = this.options.now();
      const columns =
        purpose === "test"
          ? {
              testState: result.state,
              testAt: now,
              testReason: result.reason,
              testHttpStatus: result.httpStatus,
              testAttempts: result.attempts,
            }
          : {
              deliveryState: result.state,
              deliveryAt: now,
              deliveryReason: result.reason,
              deliveryHttpStatus: result.httpStatus,
              deliveryAttempts: result.attempts,
            };
      const [current] = await tx
        .select()
        .from(schema.notificationChannels)
        .where(eq(schema.notificationChannels.id, id));
      if (!current) throw new DomainError("NOT_FOUND", "Notification channel not found", 404);
      // A channel removed while a send was in flight keeps its removal; the result is dropped.
      if (current.state !== "active") return channelView(tx, current);
      await tx
        .update(schema.notificationChannels)
        .set({ ...columns, updatedAt: now })
        .where(eq(schema.notificationChannels.id, id));
      if (actor)
        await appendAudit(
          tx,
          actor,
          current.projectId,
          `notification.channel.${purpose}`,
          `Channel ${id}: ${result.state}${result.reason ? ` (${result.reason})` : ""}`,
        );
      return channelView(tx, { ...current, ...columns, updatedAt: now });
    });
  }

  /** Fans one message out to the channels that match its project and records each channel's result. */
  private async dispatch(
    projectId: string | null | undefined,
    build: (project: Awaited<ReturnType<typeof projectOf>>) => NotificationMessage,
    key: string,
  ): Promise<NotifyResult> {
    const rows = await routeChannels(this.store.db, projectId);
    if (!rows.length || !this.options.sealer) return { state: "none", confirmed: 0, total: 0 };
    const message = build(await projectOf(this.store.db, projectId));
    const results = await Promise.all(
      rows.map(async (row) => {
        const result = await this.deliver(row, message, key);
        await this.record(null, row.id, "delivery", result).catch(() => undefined);
        return result;
      }),
    );
    const confirmed = results.filter((result) => result.state === "confirmed").length;
    const state = confirmed
      ? "notified"
      : results.some((result) => result.state === "unknown")
        ? "unknown"
        : "failed";
    return { state, confirmed, total: results.length };
  }

  /**
   * Posts a free-form status or log line to the live channels of `projectId` (plus every global
   * channel); without a project only global channels receive it. Title and body are stripped of
   * links and token-like strings before they leave the controller. Channels that fail are
   * reported in the result and in each channel's latest delivery, never thrown.
   */
  async notify(
    projectId: string | null | undefined,
    level: NotificationLevel,
    title: string,
    body: string,
    idempotencyKey: string = `notice:${randomUUID()}`,
  ): Promise<NotifyResult> {
    return this.dispatch(
      projectId,
      (project) => noticeMessage(project, level, title, body, this.options.now().toISOString()),
      idempotencyKey,
    );
  }

  /** The `IncidentNotifier` the incident outbox calls: routes one incident by its project. */
  notifier(): IncidentNotifier {
    return {
      configured: () => this.configured(),
      notify: async (incident, context) => {
        const key = context?.idempotencyKey ?? `incident:${incident.id}`;
        const result = await this.dispatch(
          incident.projectId,
          (project) => incidentOpenedMessage(incident, project),
          key,
        );
        if (result.state === "none") return { state: "failed", receipt: "no-matching-channel" };
        return {
          state: result.state,
          receipt: `confirmed:${result.confirmed}/${result.total}`,
        };
      },
      // Best effort and not retried: a resolution message is a courtesy, never a delivery proof.
      resolved: async (incident) => {
        await this.dispatch(
          incident.projectId,
          (project) => incidentResolvedMessage(incident, project),
          `incident-resolved:${incident.id}`,
        );
      },
    };
  }
}
