import { getRuntime } from "./runtime";

export interface SessionUser {
  id: string;
  name: string;
  email: string;
}

/** The signed-in user for these request headers, or undefined. */
export async function sessionUser(headers: Headers): Promise<SessionUser | undefined> {
  const runtime = await getRuntime();
  const session = await runtime.auth.api.getSession({ headers });
  return session
    ? { id: session.user.id, name: session.user.name, email: session.user.email }
    : undefined;
}
