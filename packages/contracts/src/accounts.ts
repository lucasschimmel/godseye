import { z } from "zod";

/** Console roles. The owner is unique and only exists through local enrollment. */
export const CONSOLE_ROLES = ["owner", "admin", "member"] as const;
export const ConsoleRole = z.enum(CONSOLE_ROLES);
export type ConsoleRoleValue = z.infer<typeof ConsoleRole>;
/** Roles an administrator can assign; `owner` is never assignable. */
export const AssignableRole = z.enum(["admin", "member"]);
export const PROJECT_ROLES = ["viewer", "editor"] as const;
export const ProjectRole = z.enum(PROJECT_ROLES);
export type ProjectRoleValue = z.infer<typeof ProjectRole>;

const AccountId = z.string().min(1).max(128);
const AccountName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine(
    (value) =>
      [...value].every((char) => {
        const code = char.codePointAt(0) ?? 0;
        return code > 0x1f && code !== 0x7f;
      }),
    "Control characters are not allowed",
  );
const AccountEmail = z.string().trim().toLowerCase().email().max(254).nullable();
export const ProjectGrant = z.object({ projectId: z.string().uuid(), role: ProjectRole }).strict();
export type ProjectGrantView = z.infer<typeof ProjectGrant>;
const Grants = z
  .array(ProjectGrant)
  .max(500)
  .refine(
    (grants) => new Set(grants.map((grant) => grant.projectId)).size === grants.length,
    "Each project can be granted once",
  );

/** What the authenticated account may do; the console uses it only to shape navigation. */
export const AccountAccess = z
  .object({
    role: ConsoleRole,
    /** Platform pages (server, delivery, data, jobs, Hermes, costs, journal, secrets). */
    platform: z.boolean(),
    /** Can create and administer member accounts. */
    manageAccounts: z.boolean(),
    /** Can create and administer administrator accounts (owner only). */
    manageAdmins: z.boolean(),
    /** Explicit member grants; empty for the owner and administrators, who see every project. */
    projects: z.array(ProjectGrant).max(500),
  })
  .strict();
export type AccountAccessView = z.infer<typeof AccountAccess>;

export const AccountResponse = z
  .object({
    id: AccountId,
    name: z.string().min(1).max(100),
    email: z.string().max(254).nullable(),
    role: ConsoleRole,
    status: z.enum(["active", "suspended"]),
    /** No passkey enrolled yet: the account can only be activated by its invitation link. */
    pending: z.boolean(),
    invitationExpiresAt: z.string().datetime().nullable(),
    passkeys: z.number().int().nonnegative(),
    sessions: z.number().int().nonnegative(),
    grants: z.array(ProjectGrant).max(500),
    revision: z.number().int().nonnegative(),
    current: z.boolean(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();
export type AccountView = z.infer<typeof AccountResponse>;
export const AccountsResponse = z.object({ accounts: z.array(AccountResponse).max(1000) }).strict();
export type AccountsView = z.infer<typeof AccountsResponse>;

/** The single-use invitation ticket is returned once; only its digest is stored. */
export const AccountInvitationResponse = z
  .object({
    account: AccountResponse,
    invitation: z
      .object({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: z.string().datetime() })
      .strict(),
  })
  .strict();
export type AccountInvitationView = z.infer<typeof AccountInvitationResponse>;

export const CreateAccount = z
  .object({
    name: AccountName,
    email: AccountEmail.default(null),
    role: AssignableRole,
    grants: Grants.default([]),
  })
  .strict()
  .refine((value) => value.role === "member" || value.grants.length === 0, {
    message: "Administrators see every project and take no project grants",
    path: ["grants"],
  });
export type CreateAccountInput = z.input<typeof CreateAccount>;
export const UpdateAccount = z
  .object({
    name: AccountName,
    email: AccountEmail,
    role: AssignableRole,
    grants: Grants,
    expectedRevision: z.number().int().nonnegative(),
  })
  .strict()
  .refine((value) => value.role === "member" || value.grants.length === 0, {
    message: "Administrators see every project and take no project grants",
    path: ["grants"],
  });
export type UpdateAccountInput = z.input<typeof UpdateAccount>;
export const AccountCommand = z
  .object({ expectedRevision: z.number().int().nonnegative() })
  .strict();
export const ReissueInvitation = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    /** Required when the account already has passkeys: they and its sessions are revoked. */
    resetAccess: z.boolean().default(false),
  })
  .strict();
export const UpdateProfile = z.object({ name: AccountName }).strict();
export const AccountRemovalResponse = z.object({ removed: z.literal(true) }).strict();

export const ACCOUNT_ROLE_LABEL: Record<ConsoleRoleValue, string> = {
  owner: "Propriétaire",
  admin: "Administrateur",
  member: "Membre",
};
export const PROJECT_ROLE_LABEL: Record<ProjectRoleValue, string> = {
  viewer: "Lecture",
  editor: "Contribution",
};
export const ACCOUNTS_QUERY = "accounts";
