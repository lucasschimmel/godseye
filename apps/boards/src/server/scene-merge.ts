import type { SceneElementData } from "../lib/contracts";

/** How long a deleted element is kept so that late or offline clients cannot resurrect it. */
export const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Excalidraw's own reconciliation rule, applied on the server: the higher `version` wins, and on a
 * tie the lower `versionNonce` wins. Every client applies the same rule, so all replicas converge.
 */
export function incomingWins(current: SceneElementData, incoming: SceneElementData): boolean {
  if (incoming.version !== current.version) return incoming.version > current.version;
  return (incoming.versionNonce ?? 0) < (current.versionNonce ?? 0);
}

function sameRevision(a: SceneElementData, b: SceneElementData): boolean {
  return a.version === b.version && (a.versionNonce ?? 0) === (b.versionNonce ?? 0);
}

/** Fractional indices compare as plain strings; elements without one keep their relative order. */
function byIndex(a: SceneElementData, b: SceneElementData): number {
  const left = typeof a.index === "string" ? a.index : undefined;
  const right = typeof b.index === "string" ? b.index : undefined;
  if (left === right) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return left < right ? -1 : 1;
}

export interface MergeResult {
  /** The new stored scene: live elements plus recent tombstones, in z-order. */
  elements: SceneElementData[];
  /** Incoming elements that replaced or added a stored one; these are broadcast to others. */
  accepted: SceneElementData[];
  /** Stored elements that beat a pushed copy; the pushing client must adopt them. */
  rejected: SceneElementData[];
}

/**
 * Merges a client's changed elements into the stored scene, element by element. A stale client
 * can never overwrite a newer element, and two concurrent editors of different elements both keep
 * their work. Expired tombstones are dropped.
 */
export function mergeElements(
  stored: readonly SceneElementData[],
  incoming: readonly SceneElementData[],
  now: number,
): MergeResult {
  const byId = new Map<string, SceneElementData>();
  for (const element of stored) byId.set(element.id, element);
  const accepted: SceneElementData[] = [];
  const rejected: SceneElementData[] = [];
  for (const element of incoming) {
    const current = byId.get(element.id);
    if (!current || incomingWins(current, element)) {
      byId.set(element.id, element);
      accepted.push(element);
    } else if (!sameRevision(current, element)) rejected.push(current);
  }
  const elements = [...byId.values()]
    .filter(
      (element) =>
        !element.isDeleted ||
        typeof element.updated !== "number" ||
        now - element.updated < TOMBSTONE_TTL_MS,
    )
    .sort(byIndex);
  return { elements, accepted, rejected };
}
