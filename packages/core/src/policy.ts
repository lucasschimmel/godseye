import type { OperationState } from "@godseye/contracts";
import { DomainError } from "./errors.js";

const transitions: Record<OperationState, readonly OperationState[]> = {
  queued: ["validating", "cancel_requested", "failed"],
  validating: ["running", "awaiting_approval", "failed", "cancel_requested"],
  running: ["waiting", "succeeded", "failed", "unknown", "cancel_requested"],
  waiting: ["running", "failed", "unknown", "cancel_requested"],
  awaiting_approval: ["running", "failed", "cancel_requested"],
  cancel_requested: ["cancelled", "unknown", "failed"],
  unknown: ["reconciling"],
  reconciling: ["succeeded", "failed", "cancelled", "unknown"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export function assertTransition(from: OperationState, to: OperationState): void {
  if (!transitions[from].includes(to)) {
    throw new DomainError("INVALID_TRANSITION", `Cannot transition ${from} to ${to}`, 409);
  }
}

/** Project role of a console member. Owners and administrators are never project-scoped. */
export type ProjectRole = "viewer" | "editor";
/** Console role behind an authenticated human session. */
export type ConsoleRole = "owner" | "admin" | "member";

/**
 * `owner` is full platform authority (the owner and delegated administrators). `service` is a
 * scoped workload identity whose `projectIds` delegate project authority. `member` is a console
 * account whose authority is only its explicit `projectRoles`; its `projectIds` stay empty so every
 * legacy service-scope check (`projectIds.includes`) remains closed to it.
 */
export interface Actor {
  id: string;
  kind: "owner" | "service" | "member";
  projectIds: readonly string[];
  projectRoles?: Readonly<Record<string, ProjectRole>>;
  role?: ConsoleRole;
  sessionId?: string;
  authenticatedAt?: string;
}
/** Read access for a project view: platform authority, a scoped service, or any member grant. */
export function assertProjectRead(actor: Actor, projectId: string): void {
  if (actor.kind === "owner") return;
  if (actor.kind === "member" && actor.projectRoles?.[projectId]) return;
  if (actor.kind === "service" && actor.projectIds.includes(projectId)) return;
  throw new DomainError("FORBIDDEN", "Project access is not granted", 403);
}
/** Project metadata/configuration writes: platform authority or a member holding `editor`. */
export function assertProjectWrite(actor: Actor, projectId: string): void {
  if (actor.kind === "owner") return;
  if (actor.kind === "member" && actor.projectRoles?.[projectId] === "editor") return;
  throw new DomainError("FORBIDDEN", "Project change is not granted", 403);
}
export function assertProjectAccess(actor: Actor, projectId: string): void {
  if (actor.kind !== "owner" && !actor.projectIds.includes(projectId)) {
    throw new DomainError("FORBIDDEN", "Project access is not granted", 403);
  }
}

export function assertOwner(actor: Actor): void {
  if (actor.kind !== "owner") throw new DomainError("FORBIDDEN", "Owner access is required", 403);
}
