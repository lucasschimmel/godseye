import { randomUUID } from "node:crypto";
import type { BoardEvent, BoardRoleName, PresenceEntry } from "../lib/contracts";

/** Bounds for the in-process live channel. */
export const REALTIME_LIMITS = {
  connectionsPerBoard: 50,
  connectionsPerUser: 8,
  /** A stream is closed after this long; the browser reconnects and is re-authorized. */
  streamLifetimeMs: 15 * 60 * 1000,
  heartbeatMs: 20_000,
  /** Pointer updates above this rate per connection are dropped, not queued. */
  pointersPerSecond: 30,
} as const;

/** Accessible stroke colors on both the dark and the light canvas. */
const PALETTE = [
  "#f2b84b",
  "#5cc690",
  "#6ea8fe",
  "#f06460",
  "#c084fc",
  "#2dd4bf",
  "#fb923c",
  "#f472b6",
] as const;

export function colorFor(userId: string): string {
  let hash = 0;
  for (let index = 0; index < userId.length; index++)
    hash = (hash * 31 + userId.charCodeAt(index)) >>> 0;
  return PALETTE[hash % PALETTE.length] ?? PALETTE[0];
}

export interface Subscriber {
  userId: string;
  name: string;
  role: BoardRoleName;
  send(event: BoardEvent): void;
  close(): void;
}
interface Connection extends Subscriber {
  id: string;
  boardId: string;
  color: string;
  pointerWindow: { startedAt: number; count: number };
}

/**
 * Per-process registry of live board connections. It only relays: nothing here is persisted, and
 * every write still goes through the service layer's role checks. A single Boards process serves
 * a board; several processes would need a shared bus.
 */
export class RealtimeHub {
  private readonly boards = new Map<string, Map<string, Connection>>();

  /** Registers a connection, or returns undefined when a bound is reached. */
  join(boardId: string, subscriber: Subscriber, revision: number): string | undefined {
    const connections = this.boards.get(boardId) ?? new Map<string, Connection>();
    if (connections.size >= REALTIME_LIMITS.connectionsPerBoard) return undefined;
    let own = 0;
    for (const connection of connections.values())
      if (connection.userId === subscriber.userId) own++;
    if (own >= REALTIME_LIMITS.connectionsPerUser) return undefined;
    const connection: Connection = {
      ...subscriber,
      id: randomUUID(),
      boardId,
      color: colorFor(subscriber.userId),
      pointerWindow: { startedAt: 0, count: 0 },
    };
    connections.set(connection.id, connection);
    this.boards.set(boardId, connections);
    connection.send({
      type: "hello",
      connectionId: connection.id,
      revision,
      presence: this.presence(boardId),
    });
    this.publish(boardId, { type: "presence", presence: this.presence(boardId) }, connection.id);
    return connection.id;
  }

  leave(boardId: string, connectionId: string): void {
    const connections = this.boards.get(boardId);
    if (!connections?.delete(connectionId)) return;
    if (connections.size === 0) this.boards.delete(boardId);
    else this.publish(boardId, { type: "presence", presence: this.presence(boardId) });
  }

  presence(boardId: string): PresenceEntry[] {
    return [...(this.boards.get(boardId)?.values() ?? [])].map((connection) => ({
      connectionId: connection.id,
      userId: connection.userId,
      name: connection.name,
      color: connection.color,
      role: connection.role,
    }));
  }

  /** Sends an event to every connection of a board, except the one that caused it. */
  publish(boardId: string, event: BoardEvent, exceptConnectionId?: string): void {
    for (const connection of this.boards.get(boardId)?.values() ?? [])
      if (connection.id !== exceptConnectionId) connection.send(event);
  }

  /** The connection when it exists and belongs to this user on this board. */
  owned(boardId: string, connectionId: string, userId: string): boolean {
    return this.boards.get(boardId)?.get(connectionId)?.userId === userId;
  }

  /** Relays a pointer position, dropping updates above the per-connection rate. */
  pointer(
    boardId: string,
    connectionId: string,
    event: Extract<BoardEvent, { type: "pointer" }>,
    now = Date.now(),
  ): boolean {
    const connection = this.boards.get(boardId)?.get(connectionId);
    if (!connection) return false;
    const window = connection.pointerWindow;
    if (now - window.startedAt >= 1000) {
      window.startedAt = now;
      window.count = 0;
    }
    if (++window.count > REALTIME_LIMITS.pointersPerSecond) return false;
    this.publish(boardId, event, connectionId);
    return true;
  }

  /**
   * Closes connections that lost their access: every connection of a deleted board, or one
   * user's connections after removal. A role change also closes them so that the browser
   * reconnects with the new role.
   */
  revoke(boardId: string, reason: "revoked" | "deleted", userId?: string): void {
    for (const connection of [...(this.boards.get(boardId)?.values() ?? [])]) {
      if (userId && connection.userId !== userId) continue;
      connection.send({ type: "closed", reason });
      connection.close();
      this.leave(boardId, connection.id);
    }
  }

  connectionCount(boardId: string): number {
    return this.boards.get(boardId)?.size ?? 0;
  }
}

/**
 * The process-wide hub. Kept on `globalThis` so that the dev server's module reloading cannot
 * split server functions and stream routes across two hubs. Tests create their own instances.
 */
const holder = globalThis as typeof globalThis & { __godseyeBoardsHub?: RealtimeHub };
holder.__godseyeBoardsHub ??= new RealtimeHub();
export const hub: RealtimeHub = holder.__godseyeBoardsHub;
