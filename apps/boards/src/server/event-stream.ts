import type { BoardEvent } from "../lib/contracts";
import { REALTIME_LIMITS, type RealtimeHub, type Subscriber } from "./realtime-hub";

const encoder = new TextEncoder();

/**
 * Opens a board's server-sent event stream for an already authorized member. The stream ends on
 * client disconnect, revocation, or after `streamLifetimeMs`, when the browser's EventSource
 * reconnects and goes through authorization again.
 */
export function openBoardStream(options: {
  hub: RealtimeHub;
  boardId: string;
  revision: number;
  subscriber: Omit<Subscriber, "send" | "close">;
  signal: AbortSignal;
}): Response | undefined {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let connectionId: string | undefined;
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let lifetime: ReturnType<typeof setTimeout> | undefined;

  const write = (chunk: string) => {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(chunk));
    } catch {
      // The stream was cancelled between the check and the write: finish cleanly.
      finish();
    }
  };
  const send = (event: BoardEvent) =>
    write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  function finish() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(lifetime);
    if (connectionId) options.hub.leave(options.boardId, connectionId);
    try {
      controller?.close();
    } catch {
      // Already closed by the client; nothing left to release.
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      // Tell EventSource to wait a little before reconnecting after the lifetime cut.
      write("retry: 1500\n\n");
      connectionId = options.hub.join(
        options.boardId,
        { ...options.subscriber, send, close: finish },
        options.revision,
      );
      if (!connectionId) {
        finish();
        return;
      }
      heartbeat = setInterval(() => write(": ping\n\n"), REALTIME_LIMITS.heartbeatMs);
      lifetime = setTimeout(() => {
        send({ type: "closed", reason: "expired" });
        finish();
      }, REALTIME_LIMITS.streamLifetimeMs);
      options.signal.addEventListener("abort", finish, { once: true });
    },
    cancel: finish,
  });
  if (closed && !connectionId) return undefined;
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    },
  });
}
