import { createFileRoute } from "@tanstack/react-router";
import { BoardId, PointerInput } from "../../../../lib/contracts";
import { hub } from "../../../../server/realtime-hub";
import { sessionUser } from "../../../../server/session";

const MAX_BODY_BYTES = 16 * 1024;
const empty = (status: number) => new Response(null, { status });

/**
 * POST: relays the caller's pointer to the other people on the board. Authorization was checked
 * when the live connection was opened, and losing access closes that connection, so owning a live
 * connection is enough here: no database round trip per pointer move.
 */
async function pointer({ request, params }: { request: Request; params: { boardId: string } }) {
  const user = await sessionUser(request.headers);
  if (!user) return empty(401);
  const boardId = BoardId.safeParse(params.boardId);
  const body = await request.text();
  if (!boardId.success || body.length > MAX_BODY_BYTES) return empty(400);
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return empty(400);
  }
  const input = PointerInput.safeParse(json);
  if (!input.success) return empty(400);
  if (!hub.owned(boardId.data, input.data.connectionId, user.id)) return empty(404);
  const relayed = hub.pointer(boardId.data, input.data.connectionId, {
    type: "pointer",
    ...input.data,
  });
  return empty(relayed ? 204 : 429);
}

export const Route = createFileRoute("/api/boards/$boardId/pointer")({
  server: { handlers: { POST: pointer } },
});
