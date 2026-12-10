import type { AppState, BinaryFiles } from "@excalidraw/excalidraw/types";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BoardDetail, BoardEvent, PresenceEntry, SceneAppStateData } from "./contracts";
import {
  type Api,
  applyRemoteAppState,
  applyRemoteElements,
  collaboratorsFor,
  FATAL_CODES,
  type PushResponse,
  parseEvent,
  selectedIds,
  type toBinaryFiles,
} from "./live-board";
import {
  filesToUpload,
  fingerprint,
  type SyncElement,
  SyncTracker,
  sharedAppState,
  toWire,
} from "./scene-sync";

export type SaveStatus = "saved" | "dirty" | "saving" | "error" | "readonly";
export type LinkStatus = "connecting" | "live" | "offline";
export type ClosedReason = "revoked" | "deleted" | "unavailable";

export interface LiveBoardOptions {
  board: BoardDetail;
  api: Api | null;
  push(input: {
    elements: ReturnType<typeof toWire>;
    appState?: SceneAppStateData;
    files: ReturnType<typeof filesToUpload>;
    connectionId?: string;
  }): Promise<PushResponse>;
  fetchFiles(fileIds: string[]): Promise<ReturnType<typeof toBinaryFiles>>;
  fetchBoard(): Promise<BoardDetail | undefined>;
  onRenamed(name: string): void;
  onClosed(reason: ClosedReason): void;
}

const PUSH_INTERVAL_MS = 250;
const RETRY_MS = 5_000;
const POINTER_INTERVAL_MS = 50;
const FILES_PER_PUSH = 20;
type Pointer = Extract<BoardEvent, { type: "pointer" }>;

/**
 * Keeps an Excalidraw scene in sync with the server and with everyone else on the board:
 * pushes local changes (element deltas, throttled), applies remote ones from the event stream,
 * relays pointers and maintains presence. Survives reconnects by re-reading the board.
 */
export function useLiveBoard(options: LiveBoardOptions) {
  const readOnly = options.board.role === "viewer";
  const [saveStatus, setSaveStatus] = useState<SaveStatus>(readOnly ? "readonly" : "saved");
  const [link, setLink] = useState<LinkStatus>("connecting");
  const [presence, setPresence] = useState<PresenceEntry[]>([]);
  const opts = useRef(options);
  opts.current = options;
  const tracker = useRef(new SyncTracker(options.board.scene.elements));
  const uploaded = useRef(new Set(options.board.files.map((file) => file.fileId)));
  const sharedState = useRef(JSON.stringify(options.board.scene.appState));
  const connection = useRef<string | undefined>(undefined);
  const revision = useRef(options.board.revision);
  const pointers = useRef(new Map<string, Pointer>());
  const presenceRef = useRef<PresenceEntry[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inflight = useRef(false);
  const lastFingerprint = useRef("");
  const lastPointerAt = useRef(0);

  const refreshCollaborators = useCallback(() => {
    opts.current.api?.updateScene({
      collaborators: collaboratorsFor(presenceRef.current, connection.current, pointers.current),
    });
  }, []);

  const loadMissingFiles = useCallback(async (fileIds: readonly string[]) => {
    const api = opts.current.api;
    if (!api || !fileIds.length) return;
    const present = api.getFiles();
    const missing = fileIds.filter((id) => !present[id]).slice(0, FILES_PER_PUSH);
    if (!missing.length) return;
    const files = await opts.current.fetchFiles(missing);
    for (const file of files) uploaded.current.add(file.id);
    if (files.length) api.addFiles(files);
  }, []);

  const flush = useCallback(async (): Promise<void> => {
    timer.current = undefined;
    const api = opts.current.api;
    if (!api || readOnly || inflight.current) return;
    const scene = api.getSceneElementsIncludingDeleted() as readonly SyncElement[];
    const changed = tracker.current.changed(scene);
    const state = sharedAppState(api.getAppState());
    const stateChanged = JSON.stringify(state) !== sharedState.current;
    const files = filesToUpload(scene, api.getFiles(), uploaded.current, FILES_PER_PUSH);
    if (!changed.length && !stateChanged && !files.length) {
      setSaveStatus("saved");
      return;
    }
    const elements = toWire(changed);
    inflight.current = true;
    setSaveStatus("saving");
    let result: PushResponse;
    try {
      result = await opts.current.push({
        elements,
        appState: stateChanged ? state : undefined,
        files,
        connectionId: connection.current,
      });
    } catch {
      result = { ok: false, code: "NETWORK", message: "Network error" };
    }
    inflight.current = false;
    if (!result.ok) {
      setSaveStatus("error");
      if (FATAL_CODES.has(result.code)) opts.current.onClosed("unavailable");
      else timer.current = setTimeout(() => void flush(), RETRY_MS);
      return;
    }
    tracker.current.acknowledge(elements);
    for (const file of files) uploaded.current.add(file.fileId);
    if (stateChanged) sharedState.current = JSON.stringify(state);
    revision.current = Math.max(revision.current, result.value.revision);
    tracker.current.acknowledge(result.value.rejected);
    applyRemoteElements(api, result.value.rejected);
    // Edits made while this push was in flight, or images that did not fit: go again.
    timer.current = setTimeout(() => void flush(), 0);
  }, [readOnly]);

  const schedule = useCallback(() => {
    if (readOnly) return;
    setSaveStatus((current) => (current === "saving" ? current : "dirty"));
    timer.current ??= setTimeout(() => void flush(), PUSH_INTERVAL_MS);
  }, [readOnly, flush]);

  /** Excalidraw `onChange`: only a real scene change (not a pan or a hover) schedules a push. */
  const onChange = useCallback(
    (elements: readonly SyncElement[], appState: AppState, _files: BinaryFiles) => {
      const next = fingerprint(elements, `${appState.viewBackgroundColor}:${appState.gridSize}`);
      if (next === lastFingerprint.current) return;
      const first = lastFingerprint.current === "";
      lastFingerprint.current = next;
      if (!first) schedule();
    },
    [schedule],
  );

  /** Excalidraw `onPointerUpdate`: relayed (throttled) only when somebody else is there. */
  const onPointerUpdate = useCallback(
    (payload: {
      pointer: { x: number; y: number; tool: "pointer" | "laser" };
      button: "down" | "up";
    }) => {
      const api = opts.current.api;
      const connectionId = connection.current;
      const now = Date.now();
      if (!api || !connectionId || presenceRef.current.length < 2) return;
      if (now - lastPointerAt.current < POINTER_INTERVAL_MS) return;
      lastPointerAt.current = now;
      void fetch(`/api/boards/${opts.current.board.id}/pointer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connectionId,
          x: payload.pointer.x,
          y: payload.pointer.y,
          tool: payload.pointer.tool,
          button: payload.button,
          selectedElementIds: selectedIds(api),
        }),
      }).catch(() => undefined); // A lost pointer frame is harmless; the next one replaces it.
    },
    [],
  );

  /** After a reconnect, anything missed while offline is recovered from the stored board. */
  const resync = useCallback(async () => {
    const api = opts.current.api;
    const board = await opts.current.fetchBoard();
    if (!api || !board) return;
    tracker.current.acknowledge(board.scene.elements);
    applyRemoteElements(api, board.scene.elements);
    applyRemoteAppState(api, board.scene.appState);
    sharedState.current = JSON.stringify(board.scene.appState);
    revision.current = Math.max(revision.current, board.revision);
    await loadMissingFiles(board.files.map((file) => file.fileId));
    schedule();
  }, [loadMissingFiles, schedule]);

  const handle = useCallback(
    (event: BoardEvent, source: EventSource) => {
      const api = opts.current.api;
      switch (event.type) {
        case "hello":
          connection.current = event.connectionId;
          presenceRef.current = event.presence;
          setPresence(event.presence);
          setLink("live");
          refreshCollaborators();
          if (event.revision !== revision.current) void resync();
          return;
        case "presence":
          presenceRef.current = event.presence;
          setPresence(event.presence);
          for (const id of pointers.current.keys())
            if (!event.presence.some((entry) => entry.connectionId === id))
              pointers.current.delete(id);
          refreshCollaborators();
          return;
        case "elements":
          if (!api) return;
          tracker.current.acknowledge(event.elements);
          applyRemoteElements(api, event.elements);
          if (event.appState) {
            sharedState.current = JSON.stringify(event.appState);
            applyRemoteAppState(api, event.appState);
          }
          revision.current = Math.max(revision.current, event.revision);
          void loadMissingFiles(event.fileIds);
          return;
        case "pointer":
          pointers.current.set(event.connectionId, event);
          refreshCollaborators();
          return;
        case "renamed":
          opts.current.onRenamed(event.name);
          return;
        case "closed":
          if (event.reason === "expired") return; // EventSource reconnects by itself.
          source.close();
          setLink("offline");
          opts.current.onClosed(event.reason);
      }
    },
    [refreshCollaborators, resync, loadMissingFiles],
  );

  const ready = options.api !== null;
  const boardId = options.board.id;
  useEffect(() => {
    if (!ready) return;
    const source = new EventSource(`/api/boards/${boardId}/events`);
    const listen = (message: MessageEvent<string>) => {
      const event = parseEvent(message.data);
      if (event) handle(event, source);
    };
    for (const type of ["hello", "presence", "elements", "pointer", "renamed", "closed"])
      source.addEventListener(type, listen as EventListener);
    source.onerror = () => {
      setLink("offline");
      // A refused (re)connection is final: the board is gone or access was removed.
      if (source.readyState === EventSource.CLOSED) opts.current.onClosed("unavailable");
    };
    return () => source.close();
  }, [ready, boardId, handle]);

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (timer.current || inflight.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  return { saveStatus, link, presence, onChange, onPointerUpdate };
}
