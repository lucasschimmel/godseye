import { endpointPathValues, findControlEndpoint } from "@godseye/contracts";
import { type Actor, DomainError } from "@godseye/core";

/**
 * Everything a member account may call, by operation id. Anything absent is refused before the
 * handler runs, so a new endpoint is closed to members until it is reviewed and listed here.
 * `account` acts on the caller's own credentials; `listing` is filtered to granted projects by
 * the handler; `viewer`/`editor` need that role on the `:id` project of the path.
 */
export const MEMBER_ENDPOINTS = {
  ownerSecurity: "account",
  revokeSession: "account",
  revokePasskey: "account",
  updateOwnProfile: "account",
  listProjects: "listing",
  getProject: "viewer",
  projectLifecycle: "viewer",
  projectDomains: "viewer",
  updateProject: "editor",
  createEnvironment: "editor",
  updateEnvironment: "editor",
  requestOperation: "editor",
} as const satisfies Record<string, "account" | "listing" | "viewer" | "editor">;

const forbidden = () =>
  new DomainError("FORBIDDEN", "This account does not have access to this resource", 403);

/** Owners and administrators pass; members only reach their allowlisted, granted endpoints. */
export function authorizeRequest(actor: Actor, method: string, path: string): void {
  if (actor.kind === "owner") return;
  if (actor.kind !== "member") throw forbidden();
  const endpoint = findControlEndpoint(method, path);
  const rule = endpoint
    ? (MEMBER_ENDPOINTS as Record<string, string>)[endpoint.operationId]
    : undefined;
  if (!endpoint || !rule) throw forbidden();
  if (rule !== "viewer" && rule !== "editor") return;
  const projectId = endpointPathValues(endpoint, path).id;
  const role = projectId ? actor.projectRoles?.[projectId] : undefined;
  if (!role || (rule === "editor" && role !== "editor")) throw forbidden();
}
