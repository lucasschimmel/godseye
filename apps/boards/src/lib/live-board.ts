import { CaptureUpdateAction, reconcileElements, restoreElements } from "@excalidraw/excalidraw";
import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type {
  BinaryFileData,
  Collaborator,
  ExcalidrawImperativeAPI,
  SocketId,
} from "@excalidraw/excalidraw/types";
import type {
  BoardEvent,
  BoardFileData,
  PresenceEntry,
  PushResult,
  SceneAppStateData,
  SceneElementData,
} from "./contracts";

export type Api = ExcalidrawImperativeAPI;
type Pointer = Extract<BoardEvent, { type: "pointer" }>;

/** Applies elements from the server with Excalidraw's own reconciliation; never enters undo. */
export function applyRemoteElements(api: Api, remote: readonly SceneElementData[]): void {
  if (!remote.length) return;
  const restored = restoreElements(remote as unknown as ExcalidrawElement[], null);
  const merged = reconcileElements(
    api.getSceneElementsIncludingDeleted(),
    restored as unknown as RemoteExcalidrawElement[],
    api.getAppState(),
  );
  api.updateScene({ elements: merged, captureUpdate: CaptureUpdateAction.NEVER });
}

export function applyRemoteAppState(api: Api, appState: SceneAppStateData): void {
  const current = api.getAppState();
  api.updateScene({
    appState: {
      viewBackgroundColor: appState.viewBackgroundColor ?? current.viewBackgroundColor,
      gridSize: appState.gridSize ?? current.gridSize,
    },
    captureUpdate: CaptureUpdateAction.NEVER,
  });
}

export function toBinaryFiles(files: readonly BoardFileData[]): BinaryFileData[] {
  return files.map(
    (file) =>
      ({
        id: file.fileId,
        mimeType: file.mimeType,
        dataURL: file.dataUrl,
        created: Date.now(),
      }) as unknown as BinaryFileData,
  );
}

/** Excalidraw's collaborator map: everybody else's connections, with their last pointer. */
export function collaboratorsFor(
  presence: readonly PresenceEntry[],
  ownConnectionId: string | undefined,
  pointers: ReadonlyMap<string, Pointer>,
): Map<SocketId, Collaborator> {
  const result = new Map<SocketId, Collaborator>();
  for (const entry of presence) {
    if (entry.connectionId === ownConnectionId) continue;
    const pointer = pointers.get(entry.connectionId);
    result.set(entry.connectionId as SocketId, {
      id: entry.userId,
      socketId: entry.connectionId as SocketId,
      username: entry.name,
      color: { background: entry.color, stroke: entry.color },
      ...(pointer
        ? {
            pointer: { x: pointer.x, y: pointer.y, tool: pointer.tool },
            button: pointer.button,
            selectedElementIds: Object.fromEntries(
              (pointer.selectedElementIds ?? []).map((id) => [id, true as const]),
            ),
          }
        : {}),
    });
  }
  return result;
}

/** Selected element ids, bounded to what the pointer contract accepts. */
export function selectedIds(api: Api): string[] {
  return Object.entries(api.getAppState().selectedElementIds)
    .filter(([, selected]) => selected)
    .map(([id]) => id)
    .slice(0, 200);
}

export type PushResponse =
  | { ok: true; value: PushResult }
  | { ok: false; code: string; message: string };

/** Codes after which retrying cannot help: the page must reload or the user lost access. */
export const FATAL_CODES = new Set(["UNAUTHENTICATED", "NOT_FOUND", "FORBIDDEN"]);

/** Parses one server-sent event payload; malformed data is ignored rather than trusted. */
export function parseEvent(data: string): BoardEvent | undefined {
  try {
    const event = JSON.parse(data) as BoardEvent;
    return typeof event === "object" && event !== null && typeof event.type === "string"
      ? event
      : undefined;
  } catch {
    return undefined;
  }
}
