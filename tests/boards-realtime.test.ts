import { describe, expect, it } from "vitest";
import type { BoardEvent } from "../apps/boards/src/lib/contracts";
import { openBoardStream } from "../apps/boards/src/server/event-stream";
import {
  colorFor,
  REALTIME_LIMITS,
  RealtimeHub,
  type Subscriber,
} from "../apps/boards/src/server/realtime-hub";

const BOARD = "board-1";

function listener(userId: string, role: Subscriber["role"] = "editor") {
  const received: BoardEvent[] = [];
  let closed = false;
  const subscriber: Subscriber = {
    userId,
    name: userId,
    role,
    send: (event) => received.push(event),
    close: () => {
      closed = true;
    },
  };
  return { subscriber, received, isClosed: () => closed };
}

const pointerAt = (connectionId: string, x: number) =>
  ({
    type: "pointer",
    connectionId,
    x,
    y: 0,
    tool: "pointer",
    button: "up",
  }) as const;

describe("boards realtime hub: presence", () => {
  it("greets a new connection with its id and the people already there", () => {
    const hub = new RealtimeHub();
    const alice = listener("alice");
    const bob = listener("bob");
    hub.join(BOARD, alice.subscriber, 3);

    const bobId = hub.join(BOARD, bob.subscriber, 3);

    const hello = bob.received[0];
    expect(hello?.type === "hello" && hello.connectionId).toBe(bobId);
    expect(hello?.type === "hello" && hello.presence.map((entry) => entry.userId)).toEqual([
      "alice",
      "bob",
    ]);
    expect(alice.received.at(-1)?.type).toBe("presence");
  });

  it("announces a departure to the people who stay", () => {
    const hub = new RealtimeHub();
    const alice = listener("alice");
    const bob = listener("bob");
    hub.join(BOARD, alice.subscriber, 0);
    const bobId = hub.join(BOARD, bob.subscriber, 0) ?? "";

    hub.leave(BOARD, bobId);

    const last = alice.received.at(-1);
    expect(last?.type === "presence" && last.presence.map((entry) => entry.userId)).toEqual([
      "alice",
    ]);
  });

  it("refuses a connection above the per-user bound", () => {
    const hub = new RealtimeHub();
    for (let index = 0; index < REALTIME_LIMITS.connectionsPerUser; index++)
      hub.join(BOARD, listener("alice").subscriber, 0);

    const extra = hub.join(BOARD, listener("alice").subscriber, 0);

    expect(extra).toBeUndefined();
    expect(hub.connectionCount(BOARD)).toBe(REALTIME_LIMITS.connectionsPerUser);
  });

  it("gives one person the same color in every tab", () => {
    expect(colorFor("user-42")).toBe(colorFor("user-42"));
    expect(colorFor("user-42")).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe("boards realtime hub: relaying", () => {
  it("relays an event to everyone except the connection that caused it", () => {
    const hub = new RealtimeHub();
    const alice = listener("alice");
    const bob = listener("bob");
    const aliceId = hub.join(BOARD, alice.subscriber, 0);
    hub.join(BOARD, bob.subscriber, 0);
    const before = alice.received.length;

    hub.publish(BOARD, { type: "renamed", name: "Plan" }, aliceId);

    expect(alice.received.length).toBe(before);
    expect(bob.received.at(-1)).toEqual({ type: "renamed", name: "Plan" });
  });

  it("never relays to another board", () => {
    const hub = new RealtimeHub();
    const elsewhere = listener("carol");
    hub.join("board-2", elsewhere.subscriber, 0);
    const before = elsewhere.received.length;

    hub.publish(BOARD, { type: "renamed", name: "Secret" });

    expect(elsewhere.received.length).toBe(before);
  });

  it("drops pointer updates above the per-second rate", () => {
    const hub = new RealtimeHub();
    const aliceId = hub.join(BOARD, listener("alice").subscriber, 0) ?? "";
    hub.join(BOARD, listener("bob").subscriber, 0);

    const outcomes = Array.from({ length: REALTIME_LIMITS.pointersPerSecond + 5 }, (_, index) =>
      hub.pointer(BOARD, aliceId, pointerAt(aliceId, index), 1_000),
    );

    expect(outcomes.filter(Boolean)).toHaveLength(REALTIME_LIMITS.pointersPerSecond);
    expect(hub.pointer(BOARD, aliceId, pointerAt(aliceId, 0), 2_001)).toBe(true);
  });

  it("only accepts a pointer from the user who owns the connection", () => {
    const hub = new RealtimeHub();
    const aliceId = hub.join(BOARD, listener("alice").subscriber, 0) ?? "";

    expect(hub.owned(BOARD, aliceId, "alice")).toBe(true);
    expect(hub.owned(BOARD, aliceId, "mallory")).toBe(false);
    expect(hub.owned("board-2", aliceId, "alice")).toBe(false);
  });
});

describe("boards realtime hub: revocation", () => {
  it("closes only the removed member's connections and tells them why", () => {
    const hub = new RealtimeHub();
    const alice = listener("alice", "owner");
    const bob = listener("bob");
    hub.join(BOARD, alice.subscriber, 0);
    hub.join(BOARD, bob.subscriber, 0);

    hub.revoke(BOARD, "revoked", "bob");

    expect(bob.isClosed()).toBe(true);
    expect(bob.received.at(-1)).toEqual({ type: "closed", reason: "revoked" });
    expect(alice.isClosed()).toBe(false);
    expect(hub.presence(BOARD).map((entry) => entry.userId)).toEqual(["alice"]);
  });

  it("closes every connection of a deleted board", () => {
    const hub = new RealtimeHub();
    const alice = listener("alice", "owner");
    const bob = listener("bob");
    hub.join(BOARD, alice.subscriber, 0);
    hub.join(BOARD, bob.subscriber, 0);

    hub.revoke(BOARD, "deleted");

    expect(alice.isClosed() && bob.isClosed()).toBe(true);
    expect(hub.connectionCount(BOARD)).toBe(0);
  });
});

describe("boards event stream", () => {
  async function firstChunks(response: Response, count: number): Promise<string> {
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (let index = 0; index < count && reader; index++) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    return text;
  }

  it("streams server-sent events and leaves the hub when the client goes away", async () => {
    const hub = new RealtimeHub();
    const abort = new AbortController();
    const response = openBoardStream({
      hub,
      boardId: BOARD,
      revision: 9,
      subscriber: { userId: "alice", name: "Alice", role: "owner" },
      signal: abort.signal,
    });

    const text = response ? await firstChunks(response, 2) : "";
    abort.abort();

    expect(response?.headers.get("content-type")).toContain("text/event-stream");
    expect(text).toContain("event: hello");
    expect(text).toContain('"revision":9');
    expect(hub.connectionCount(BOARD)).toBe(0);
  });

  it("returns no stream when the connection bound is reached", () => {
    const hub = new RealtimeHub();
    for (let index = 0; index < REALTIME_LIMITS.connectionsPerUser; index++)
      hub.join(BOARD, listener("alice").subscriber, 0);

    const response = openBoardStream({
      hub,
      boardId: BOARD,
      revision: 0,
      subscriber: { userId: "alice", name: "Alice", role: "owner" },
      signal: new AbortController().signal,
    });

    expect(response).toBeUndefined();
  });
});
