import { z } from "zod";
import { BOARD_LIMITS } from "../server/limits";

export const BoardName = z.string().trim().min(1).max(BOARD_LIMITS.nameLength);
export const BoardId = z.uuid();
export const MemberRole = z.enum(["editor", "viewer"]);

/** The persisted subset of Excalidraw's app state. Everything else is per-viewer UI state. */
export const SceneAppState = z
  .object({
    viewBackgroundColor: z.string().max(40).optional(),
    gridSize: z.number().int().min(0).max(200).nullable().optional(),
  })
  .strict();
export type SceneAppStateData = z.infer<typeof SceneAppState>;

/**
 * One Excalidraw element. Only the fields the server reasons about are typed; the other fields
 * are stored and relayed as they are. Deleted elements (`isDeleted`) are kept for a while as
 * tombstones so that a deletion reaches every replica.
 */
export const SceneElement = z
  .object({
    id: z.string().min(1).max(100),
    version: z.number().int().min(0),
    versionNonce: z.number().int().optional(),
    isDeleted: z.boolean().optional(),
    updated: z.number().optional(),
    index: z.string().max(200).nullable().optional(),
  })
  .catchall(z.json());
export type SceneElementData = z.infer<typeof SceneElement>;

export const Scene = z
  .object({
    elements: z.array(SceneElement).max(BOARD_LIMITS.sceneElements),
    appState: SceneAppState,
  })
  .strict();
export type SceneData = z.infer<typeof Scene>;
export const EMPTY_SCENE: SceneData = { elements: [], appState: {} };

export const BoardFile = z
  .object({
    fileId: z.string().min(1).max(100),
    mimeType: z.string().regex(/^image\/(png|jpeg|gif|webp|svg\+xml)$/),
    dataUrl: z.string().max(BOARD_LIMITS.fileBytes * 2),
  })
  .strict();
export type BoardFileData = z.infer<typeof BoardFile>;

/** Live-connection id issued by the event stream; lets the server skip echoing a push back. */
export const ConnectionId = z.uuid();

/** A client sends only the elements it changed since its last acknowledged push. */
export const PushChangesInput = z
  .object({
    boardId: BoardId,
    connectionId: ConnectionId.optional(),
    elements: z.array(SceneElement).max(BOARD_LIMITS.sceneElements),
    appState: SceneAppState.optional(),
    files: z.array(BoardFile).max(BOARD_LIMITS.filesPerSave).default([]),
  })
  .strict();
export type PushChangesInput = z.input<typeof PushChangesInput>;

export const FetchFilesInput = z
  .object({
    boardId: BoardId,
    fileIds: z.array(z.string().min(1).max(100)).min(1).max(BOARD_LIMITS.filesPerSave),
  })
  .strict();

/** Pointer position relayed to the other people on the board. Never stored. */
export const PointerInput = z
  .object({
    connectionId: ConnectionId,
    x: z.number().finite(),
    y: z.number().finite(),
    tool: z.enum(["pointer", "laser"]),
    button: z.enum(["up", "down"]),
    selectedElementIds: z.array(z.string().max(100)).max(200).optional(),
  })
  .strict();
export type PointerData = z.infer<typeof PointerInput>;

export const CreateBoardInput = z.object({ name: BoardName }).strict();
export const RenameBoardInput = z.object({ boardId: BoardId, name: BoardName }).strict();
export const BoardIdInput = z.object({ boardId: BoardId }).strict();
export const AddMemberInput = z
  .object({ boardId: BoardId, email: z.email().max(254), role: MemberRole })
  .strict();
export const SetMemberRoleInput = z
  .object({ boardId: BoardId, userId: z.string().min(1).max(100), role: MemberRole })
  .strict();
export const RemoveMemberInput = z
  .object({ boardId: BoardId, userId: z.string().min(1).max(100) })
  .strict();

export type BoardRoleName = "owner" | "editor" | "viewer";
export interface BoardSummary {
  id: string;
  name: string;
  role: BoardRoleName;
  revision: number;
  updatedAt: string;
}
export interface BoardDetail extends BoardSummary {
  scene: SceneData;
  files: BoardFileData[];
}
export interface MemberView {
  userId: string;
  name: string;
  email: string;
  role: BoardRoleName;
}
export interface PushResult {
  revision: number;
  updatedAt: string;
  /** Stored elements that were newer than the pushed copies; the client adopts them. */
  rejected: SceneElementData[];
}

/** Someone currently connected to a board. One person may hold several connections (tabs). */
export interface PresenceEntry {
  connectionId: string;
  userId: string;
  name: string;
  color: string;
  role: BoardRoleName;
}

/** Messages on a board's event stream (`/api/boards/:id/events`). */
export type BoardEvent =
  | { type: "hello"; connectionId: string; revision: number; presence: PresenceEntry[] }
  | { type: "presence"; presence: PresenceEntry[] }
  | {
      type: "elements";
      revision: number;
      elements: SceneElementData[];
      appState?: SceneAppStateData;
      fileIds: string[];
    }
  | ({ type: "pointer" } & PointerData)
  | { type: "renamed"; name: string }
  | { type: "closed"; reason: "revoked" | "deleted" | "expired" };
