import { createFileRoute } from "@tanstack/react-router";
import { BoardId } from "../../../../lib/contracts";
import { liveAccess } from "../../../../server/boards-service";
import { BoardError } from "../../../../server/errors";
import { openBoardStream } from "../../../../server/event-stream";
import { hub } from "../../../../server/realtime-hub";
import { getRuntime } from "../../../../server/runtime";
import { sessionUser } from "../../../../server/session";

const plain = (status: number, text: string) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

/** GET: the board's live event stream (presence, element changes, pointers). Members only. */
async function events({ request, params }: { request: Request; params: { boardId: string } }) {
  const user = await sessionUser(request.headers);
  if (!user) return plain(401, "Sign in to continue");
  const boardId = BoardId.safeParse(params.boardId);
  if (!boardId.success) return plain(404, "Board not found");
  const { db } = await getRuntime();
  let access: Awaited<ReturnType<typeof liveAccess>>;
  try {
    access = await liveAccess(db, user.id, boardId.data);
  } catch (error) {
    if (error instanceof BoardError) return plain(error.status, error.message);
    throw error;
  }
  const response = openBoardStream({
    hub,
    boardId: boardId.data,
    revision: access.revision,
    subscriber: { userId: user.id, name: user.name, role: access.role },
    signal: request.signal,
  });
  return response ?? plain(429, "Too many live connections to this board");
}

export const Route = createFileRoute("/api/boards/$boardId/events")({
  server: { handlers: { GET: events } },
});
