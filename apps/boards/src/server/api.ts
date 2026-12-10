import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import {
  AddMemberInput,
  BoardIdInput,
  CreateBoardInput,
  FetchFilesInput,
  PushChangesInput,
  RemoveMemberInput,
  RenameBoardInput,
  SetMemberRoleInput,
} from "../lib/contracts";
import * as service from "./boards-service";
import { BoardError } from "./errors";
import { hub } from "./realtime-hub";
import { getRuntime } from "./runtime";
import { sessionUser } from "./session";

/** Server functions: the only way the UI reaches the data. Each one re-checks the session. */
async function authenticated() {
  const runtime = await getRuntime();
  const user = await sessionUser(getRequest().headers);
  if (!user) throw new BoardError("UNAUTHENTICATED", "Sign in to continue");
  return { db: runtime.db, userId: user.id, user };
}

/**
 * Failures cross the wire as a typed result: expected BoardError values are returned, anything
 * else is logged server-side and replaced by a generic message.
 */
export type Outcome<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string; details?: Record<string, string | number | null> };
async function outcome<T>(work: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof BoardError)
      return { ok: false, code: error.code, message: error.message, details: error.details };
    console.error("boards: unexpected server error", error);
    return { ok: false, code: "INTERNAL", message: "Something went wrong" };
  }
}

export const currentUser = createServerFn({ method: "GET" }).handler(
  async () => (await sessionUser(getRequest().headers)) ?? null,
);

export const listBoardsFn = createServerFn({ method: "GET" }).handler(() =>
  outcome(async () => {
    const { db, userId } = await authenticated();
    return service.listBoards(db, userId);
  }),
);
export const createBoardFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => CreateBoardInput.parse(input))
  .handler(({ data }) =>
    outcome(async () => {
      const { db, userId } = await authenticated();
      return service.createBoard(db, userId, data.name);
    }),
  );
export const getBoardFn = createServerFn({ method: "GET" })
  .validator((input: unknown) => BoardIdInput.parse(input))
  .handler(({ data }) =>
    outcome(async () => {
      const { db, userId } = await authenticated();
      return service.getBoard(db, userId, data.boardId);
    }),
  );
/** Merges the caller's changed elements and relays the accepted ones to the other people. */
export const pushChangesFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => PushChangesInput.parse(input))
  .handler(({ data }) =>
    outcome(async () => {
      const { db, userId } = await authenticated();
      const pushed = await service.pushChanges(db, userId, data);
      if (pushed.accepted.length || pushed.appState || pushed.fileIds.length)
        hub.publish(
          data.boardId,
          {
            type: "elements",
            revision: pushed.revision,
            elements: pushed.accepted,
            appState: pushed.appState,
            fileIds: pushed.fileIds,
          },
          data.connectionId,
        );
      return { revision: pushed.revision, updatedAt: pushed.updatedAt, rejected: pushed.rejected };
    }),
  );
export const getFilesFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => FetchFilesInput.parse(input))
  .handler(({ data }) =>
    outcome(async () => {
      const { db, userId } = await authenticated();
      return service.getFiles(db, userId, data.boardId, data.fileIds);
    }),
  );
export const renameBoardFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => RenameBoardInput.parse(input))
  .handler(({ data }) =>
    outcome(async () => {
      const { db, userId } = await authenticated();
      await service.renameBoard(db, userId, data.boardId, data.name);
      hub.publish(data.boardId, { type: "renamed", name: data.name });
    }),
  );
export const deleteBoardFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => BoardIdInput.parse(input))
  .handler(({ data }) =>
    outcome(async () => {
      const { db, userId } = await authenticated();
      await service.deleteBoard(db, userId, data.boardId);
      hub.revoke(data.boardId, "deleted");
    }),
  );
export const listMembersFn = createServerFn({ method: "GET" })
  .validator((input: unknown) => BoardIdInput.parse(input))
  .handler(({ data }) =>
    outcome(async () => {
      const { db, userId } = await authenticated();
      return service.listMembers(db, userId, data.boardId);
    }),
  );
export const addMemberFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => AddMemberInput.parse(input))
  .handler(({ data }) =>
    outcome(async () => {
      const { db, userId } = await authenticated();
      await service.addMember(db, userId, data);
    }),
  );
export const setMemberRoleFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => SetMemberRoleInput.parse(input))
  .handler(({ data }) =>
    outcome(async () => {
      const { db, userId } = await authenticated();
      await service.setMemberRole(db, userId, data);
      // The member's tabs reconnect and are authorized again with the new role.
      hub.revoke(data.boardId, "revoked", data.userId);
    }),
  );
export const removeMemberFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => RemoveMemberInput.parse(input))
  .handler(({ data }) =>
    outcome(async () => {
      const { db, userId } = await authenticated();
      await service.removeMember(db, userId, data);
      hub.revoke(data.boardId, "revoked", data.userId);
    }),
  );
