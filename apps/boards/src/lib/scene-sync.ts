import type { BoardFileData, SceneAppStateData, SceneElementData } from "./contracts";

/** The element fields the sync layer reads. Excalidraw elements satisfy it structurally. */
export interface SyncElement {
  readonly id: string;
  readonly version: number;
  readonly versionNonce: number;
  readonly isDeleted: boolean;
  readonly type: string;
  readonly fileId?: string | null;
}
export interface SyncFile {
  readonly mimeType: string;
  readonly dataURL: string;
}

const IMAGE_MIME = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;
const key = (element: { version: number; versionNonce?: number }) =>
  `${element.version}:${element.versionNonce ?? 0}`;

/**
 * Remembers which version of every element the server already has, so that a client only sends
 * the elements it changed. Remote elements are acknowledged too: they never bounce back.
 */
export class SyncTracker {
  private readonly known = new Map<string, string>();

  constructor(initial: readonly { id: string; version: number; versionNonce?: number }[] = []) {
    this.acknowledge(initial);
  }

  changed<T extends SyncElement>(elements: readonly T[]): T[] {
    return elements.filter((element) => this.known.get(element.id) !== key(element));
  }

  acknowledge(elements: readonly { id: string; version: number; versionNonce?: number }[]): void {
    for (const element of elements) this.known.set(element.id, key(element));
  }
}

/** Plain JSON copies: Excalidraw leaves `undefined` fields that the server would drop anyway. */
export function toWire(elements: readonly SyncElement[]): SceneElementData[] {
  return JSON.parse(JSON.stringify(elements)) as SceneElementData[];
}

/** The scene-level settings that are shared with everybody; everything else is per viewer. */
export function sharedAppState(appState: {
  viewBackgroundColor: string;
  gridSize: number | null;
}): SceneAppStateData {
  return { viewBackgroundColor: appState.viewBackgroundColor, gridSize: appState.gridSize ?? null };
}

/**
 * Images referenced by live elements that the server does not have yet, at most `limit` of them
 * (the rest go with the next push).
 */
export function filesToUpload(
  elements: readonly SyncElement[],
  files: Readonly<Record<string, SyncFile | undefined>>,
  uploaded: ReadonlySet<string>,
  limit: number,
): BoardFileData[] {
  const result: BoardFileData[] = [];
  for (const element of elements) {
    if (result.length >= limit) break;
    if (element.isDeleted || element.type !== "image" || !element.fileId) continue;
    if (uploaded.has(element.fileId) || result.some((file) => file.fileId === element.fileId))
      continue;
    const file = files[element.fileId];
    if (file && IMAGE_MIME.test(file.mimeType))
      result.push({ fileId: element.fileId, mimeType: file.mimeType, dataUrl: file.dataURL });
  }
  return result;
}

/** Cheap change fingerprint: Excalidraw bumps an element's `version` on every edit. */
export function fingerprint(elements: readonly SyncElement[], background: string): string {
  let sum = 0;
  for (const element of elements) sum += element.version + (element.isDeleted ? 1 : 0);
  return `${elements.length}:${sum}:${background}`;
}
