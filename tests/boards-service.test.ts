import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as service from "../apps/boards/src/server/boards-service";
import { type BoardsStore, openBoardsStore } from "../apps/boards/src/server/db";
import { BoardError } from "../apps/boards/src/server/errors";
import { BOARD_LIMITS } from "../apps/boards/src/server/limits";
import { boardFiles, user } from "../apps/boards/src/server/schema";

let store: BoardsStore;
const now = new Date();
const people = {
  alice: { id: "u-alice", email: "alice@example.test" },
  bob: { id: "u-bob", email: "bob@example.test" },
  carol: { id: "u-carol", email: "carol@example.test" },
};

const rectangle = (id: string, version = 1, extra: Record<string, unknown> = {}) => ({
  id,
  type: "rectangle",
  version,
  versionNonce: 100,
  isDeleted: false,
  ...extra,
});
const elements = (...ids: string[]) => ids.map((id) => rectangle(id));
const PIXEL = "data:image/png;base64,iVBORw0KGgo=";

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof BoardError) return error.code;
    throw error;
  }
  return "OK";
}

beforeAll(async () => {
  store = await openBoardsStore({ dataDir: "memory://" });
  for (const person of Object.values(people))
    await store.db.insert(user).values({
      id: person.id,
      name: person.id,
      email: person.email,
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    });
});
afterAll(async () => {
  await store.close();
});

describe("boards: ownership and visibility", () => {
  it("lists only the boards a user is a member of", async () => {
    const mine = await service.createBoard(store.db, people.alice.id, "Alice only");
    expect((await service.listBoards(store.db, people.alice.id)).map((b) => b.id)).toContain(
      mine.id,
    );
    expect((await service.listBoards(store.db, people.bob.id)).map((b) => b.id)).not.toContain(
      mine.id,
    );
  });

  it("answers NOT_FOUND, not FORBIDDEN, to a non-member so existence is not leaked", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Hidden");
    expect(await codeOf(service.getBoard(store.db, people.bob.id, board.id))).toBe("NOT_FOUND");
    expect(
      await codeOf(
        service.pushChanges(store.db, people.bob.id, {
          boardId: board.id,
          elements: elements("a"),
          files: [],
        }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("enforces the per-owner board limit", async () => {
    const limited = "u-limited";
    await store.db.insert(user).values({
      id: limited,
      name: limited,
      email: "limited@example.test",
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    });
    for (let index = 0; index < BOARD_LIMITS.boardsPerOwner; index++)
      await service.createBoard(store.db, limited, `b${index}`);
    expect(await codeOf(service.createBoard(store.db, limited, "one too many"))).toBe(
      "LIMIT_REACHED",
    );
  });
});

describe("boards: element pushes", () => {
  const push = (boardId: string, pushed: unknown[], userId = people.alice.id) =>
    service.pushChanges(store.db, userId, {
      boardId,
      elements: pushed as ReturnType<typeof rectangle>[],
      files: [],
    });
  const storedIds = async (boardId: string) =>
    (await service.getBoard(store.db, people.alice.id, boardId)).scene.elements.map(
      (element) => element.id,
    );

  it("increments the revision and persists the pushed elements", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Draft");

    const pushed = await push(board.id, elements("a", "b"));

    expect(pushed.revision).toBe(1);
    expect((await service.getBoard(store.db, people.alice.id, board.id)).revision).toBe(1);
    expect(await storedIds(board.id)).toEqual(["a", "b"]);
  });

  it("keeps both editors' work when they change different elements", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Two editors");

    await push(board.id, elements("from-alice"));
    await push(board.id, elements("from-bob"));

    expect((await storedIds(board.id)).sort()).toEqual(["from-alice", "from-bob"]);
  });

  it("refuses a stale copy of an element and returns the newer stored one", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Stale");
    await push(board.id, [rectangle("shared", 5, { label: "newer" })]);

    const stale = await push(board.id, [rectangle("shared", 3, { label: "older" })]);

    expect(stale.rejected.map((element) => [element.id, element.version])).toEqual([["shared", 5]]);
    const loaded = await service.getBoard(store.db, people.alice.id, board.id);
    expect(loaded.scene.elements[0]?.label).toBe("newer");
  });

  it("breaks a version tie with the lower versionNonce, as every client does", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Tie");
    await push(board.id, [rectangle("tie", 2, { versionNonce: 50, label: "high-nonce" })]);

    await push(board.id, [rectangle("tie", 2, { versionNonce: 10, label: "low-nonce" })]);

    const loaded = await service.getBoard(store.db, people.alice.id, board.id);
    expect(loaded.scene.elements[0]?.label).toBe("low-nonce");
  });

  it("converges when two pushes race on the same element", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Race");

    const results = await Promise.all([
      push(board.id, [rectangle("raced", 4, { label: "v4" })]),
      push(board.id, [rectangle("raced", 7, { label: "v7" })]),
    ]);

    const loaded = await service.getBoard(store.db, people.alice.id, board.id);
    expect(loaded.scene.elements[0]?.label).toBe("v7");
    expect(loaded.revision).toBe(2);
    expect(results.map((result) => result.revision).sort()).toEqual([1, 2]);
  });

  it("keeps a recent deletion as a tombstone and drops expired ones", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Tombstones");
    const longAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
    await push(board.id, [
      rectangle("recent", 2, { isDeleted: true, updated: Date.now() }),
      rectangle("expired", 2, { isDeleted: true, updated: longAgo }),
    ]);

    // A stale live copy of the recently deleted element must not resurrect it.
    await push(board.id, [rectangle("recent", 1)]);

    const loaded = await service.getBoard(store.db, people.alice.id, board.id);
    expect(loaded.scene.elements.map((element) => [element.id, element.isDeleted])).toEqual([
      ["recent", true],
    ]);
  });

  it("orders stored elements by their fractional index", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Order");

    await push(board.id, [
      rectangle("top", 1, { index: "a2" }),
      rectangle("bottom", 1, { index: "a0" }),
    ]);
    await push(board.id, [rectangle("middle", 1, { index: "a1" })]);

    expect(await storedIds(board.id)).toEqual(["bottom", "middle", "top"]);
  });

  it("rejects a malformed element instead of storing it", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Invalid");

    // Deliberately violates the contract: an element without an id or version.
    const attempt = push(board.id, [{ noId: true }]);

    await expect(attempt).rejects.toThrow();
    expect((await service.getBoard(store.db, people.alice.id, board.id)).revision).toBe(0);
  });

  it("refuses a push that would exceed the per-board element limit", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Crowded");
    const many = Array.from({ length: BOARD_LIMITS.sceneElements }, (_, index) =>
      rectangle(`e${index}`),
    );
    await push(board.id, many);

    const code = await codeOf(push(board.id, elements("one-more")));

    expect(code).toBe("LIMIT_REACHED");
  });

  it("stores each image once and serves it back to members by id", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Images");
    const file = { fileId: "f1", mimeType: "image/png", dataUrl: PIXEL } as const;
    const image = rectangle("img", 1, { type: "image", fileId: "f1" });

    const first = await service.pushChanges(store.db, people.alice.id, {
      boardId: board.id,
      elements: [image],
      files: [file],
    });
    await service.pushChanges(store.db, people.alice.id, {
      boardId: board.id,
      elements: [rectangle("img", 2, { type: "image", fileId: "f1" })],
      files: [file],
    });

    expect(first.fileIds).toEqual(["f1"]);
    const rows = await store.db.select().from(boardFiles);
    expect(rows.filter((row) => row.boardId === board.id)).toHaveLength(1);
    const served = await service.getFiles(store.db, people.alice.id, board.id, ["f1", "nope"]);
    expect(served.map((served) => served.fileId)).toEqual(["f1"]);
    expect(await codeOf(service.getFiles(store.db, people.bob.id, board.id, ["f1"]))).toBe(
      "NOT_FOUND",
    );
  });
});

describe("boards: sharing and roles", () => {
  it("lets an editor save but not rename, delete or share; a viewer cannot save", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Shared");
    await service.addMember(store.db, people.alice.id, {
      boardId: board.id,
      email: people.bob.email,
      role: "editor",
    });
    await service.addMember(store.db, people.alice.id, {
      boardId: board.id,
      email: people.carol.email,
      role: "viewer",
    });
    await service.pushChanges(store.db, people.bob.id, {
      boardId: board.id,
      elements: elements("by-bob"),
      files: [],
    });
    expect(
      await codeOf(
        service.pushChanges(store.db, people.carol.id, {
          boardId: board.id,
          elements: elements("by-carol"),
          files: [],
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(await codeOf(service.renameBoard(store.db, people.bob.id, board.id, "x"))).toBe(
      "FORBIDDEN",
    );
    expect(await codeOf(service.deleteBoard(store.db, people.bob.id, board.id))).toBe("FORBIDDEN");
    expect(
      await codeOf(
        service.addMember(store.db, people.bob.id, {
          boardId: board.id,
          email: people.carol.email,
          role: "editor",
        }),
      ),
    ).toBe("FORBIDDEN");
    // A shared board shows up for the invited users.
    expect((await service.listBoards(store.db, people.carol.id)).map((b) => b.id)).toContain(
      board.id,
    );
  });

  it("reports an unknown email as NOT_FOUND and updates the role on re-share", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Roles");
    expect(
      await codeOf(
        service.addMember(store.db, people.alice.id, {
          boardId: board.id,
          email: "nobody@example.test",
          role: "viewer",
        }),
      ),
    ).toBe("NOT_FOUND");
    await service.addMember(store.db, people.alice.id, {
      boardId: board.id,
      email: people.bob.email,
      role: "viewer",
    });
    await service.addMember(store.db, people.alice.id, {
      boardId: board.id,
      email: people.bob.email,
      role: "editor",
    });
    const members = await service.listMembers(store.db, people.alice.id, board.id);
    expect(members.find((member) => member.userId === people.bob.id)?.role).toBe("editor");
  });

  it("never lets the owner row be demoted, re-shared over, or removed", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Owner safe");
    expect(
      await codeOf(
        service.setMemberRole(store.db, people.alice.id, {
          boardId: board.id,
          userId: people.alice.id,
          role: "viewer",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await codeOf(
        service.removeMember(store.db, people.alice.id, {
          boardId: board.id,
          userId: people.alice.id,
        }),
      ),
    ).toBe("FORBIDDEN");
    await service.addMember(store.db, people.alice.id, {
      boardId: board.id,
      email: people.alice.email,
      role: "viewer",
    });
    const members = await service.listMembers(store.db, people.alice.id, board.id);
    expect(members.find((member) => member.userId === people.alice.id)?.role).toBe("owner");
  });

  it("lets a member leave on their own and loses access afterwards", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "Leave");
    await service.addMember(store.db, people.alice.id, {
      boardId: board.id,
      email: people.bob.email,
      role: "editor",
    });
    await service.removeMember(store.db, people.bob.id, {
      boardId: board.id,
      userId: people.bob.id,
    });
    expect(await codeOf(service.getBoard(store.db, people.bob.id, board.id))).toBe("NOT_FOUND");
    // But a non-owner cannot remove somebody else.
    await service.addMember(store.db, people.alice.id, {
      boardId: board.id,
      email: people.bob.email,
      role: "editor",
    });
    await service.addMember(store.db, people.alice.id, {
      boardId: board.id,
      email: people.carol.email,
      role: "editor",
    });
    expect(
      await codeOf(
        service.removeMember(store.db, people.bob.id, {
          boardId: board.id,
          userId: people.carol.id,
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("deletes the board together with its members and images", async () => {
    const board = await service.createBoard(store.db, people.alice.id, "To delete");
    await service.pushChanges(store.db, people.alice.id, {
      boardId: board.id,
      elements: elements("img"),
      files: [{ fileId: "gone", mimeType: "image/png", dataUrl: PIXEL }],
    });
    await service.deleteBoard(store.db, people.alice.id, board.id);
    expect(await codeOf(service.getBoard(store.db, people.alice.id, board.id))).toBe("NOT_FOUND");
    const rows = await store.db.select().from(boardFiles);
    expect(rows.some((row) => row.boardId === board.id)).toBe(false);
  });
});
