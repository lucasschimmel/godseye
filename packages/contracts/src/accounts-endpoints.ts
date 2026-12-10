import {
  AccountCommand,
  AccountInvitationResponse,
  AccountRemovalResponse,
  AccountResponse,
  AccountsResponse,
  CreateAccount,
  ReissueInvitation,
  UpdateAccount,
  UpdateProfile,
} from "./accounts.js";
import type { ControlEndpoint } from "./http-endpoints.js";

const owner = "owner" as const;
const command = (
  action: string,
  request: ControlEndpoint["request"],
  response: ControlEndpoint["response"] = AccountResponse,
) =>
  ({
    method: "POST",
    path: `/accounts/:id/${action}`,
    operationId: `${action}Account`,
    request,
    response,
    success: 200,
    access: owner,
    idempotent: true,
    textId: true,
  }) as const satisfies ControlEndpoint;

/**
 * Console account administration. Every route needs an authenticated session; the handlers further
 * require the owner (administrators) or an administrator (members) and a recent passkey for writes.
 */
export const ACCOUNT_HTTP_ENDPOINTS = [
  {
    method: "GET",
    path: "/accounts",
    operationId: "listAccounts",
    response: AccountsResponse,
    success: 200,
    access: owner,
  },
  {
    method: "POST",
    path: "/accounts",
    operationId: "createAccount",
    request: CreateAccount,
    response: AccountInvitationResponse,
    success: 201,
    access: owner,
    idempotent: true,
  },
  {
    method: "PUT",
    path: "/accounts/:id",
    operationId: "updateAccount",
    request: UpdateAccount,
    response: AccountResponse,
    success: 200,
    access: owner,
    idempotent: true,
    textId: true,
  },
  command("invitation", ReissueInvitation, AccountInvitationResponse),
  command("suspend", AccountCommand),
  command("reactivate", AccountCommand),
  command("remove", AccountCommand, AccountRemovalResponse),
  {
    method: "PUT",
    path: "/owner/profile",
    operationId: "updateOwnProfile",
    request: UpdateProfile,
    response: AccountResponse,
    success: 200,
    access: owner,
  },
] as const satisfies readonly ControlEndpoint[];
