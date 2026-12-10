import type { OwnerAuthenticatedView, ProjectRoleValue } from "@godseye/contracts";

/**
 * What the signed-in account may see, derived from the server's session status. The console only
 * shapes navigation with it; every request is still authorized by the control API.
 */
export interface ConsoleAccess {
  role: OwnerAuthenticatedView["access"]["role"];
  platform: boolean;
  manageAccounts: boolean;
  manageAdmins: boolean;
  /** `manage` for the owner and administrators, the grant for a member, null without access. */
  projectRole(projectId: string): "manage" | ProjectRoleValue | null;
  canEditProject(projectId: string): boolean;
}

export function accessOf(status: OwnerAuthenticatedView): ConsoleAccess {
  const { access } = status;
  const grants = new Map(access.projects.map((grant) => [grant.projectId, grant.role]));
  const projectRole = (projectId: string) =>
    access.platform ? ("manage" as const) : (grants.get(projectId) ?? null);
  return {
    role: access.role,
    platform: access.platform,
    manageAccounts: access.manageAccounts,
    manageAdmins: access.manageAdmins,
    projectRole,
    canEditProject: (projectId) => {
      const role = projectRole(projectId);
      return role === "manage" || role === "editor";
    },
  };
}

/** Pages a member account can open; every other page is platform-only. */
const MEMBER_PATHS = [
  /^\/projects\/?$/,
  /^\/projects\/(?!new(?:\/|$))[^/]+\/?$/,
  /^\/settings\/?$/,
];
export function memberCanOpen(pathname: string): boolean {
  return MEMBER_PATHS.some((pattern) => pattern.test(pathname));
}
