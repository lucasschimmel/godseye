import { randomUUID } from "node:crypto";
import { CONTROL_HTTP_ENDPOINTS } from "@godseye/contracts";
import { InfrastructureEngine } from "@godseye/core";
import { schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../apps/control-api/src/app.js";
import { loadConfiguration } from "../apps/control-api/src/config.js";
import { MEMBER_ENDPOINTS } from "../apps/control-api/src/identity/authorization.js";
import { projectInput } from "./helpers.js";
import { type OwnerAuthFixture, ownerAuthFixture } from "./owner-auth-fixture.js";

type Session = Awaited<ReturnType<OwnerAuthFixture["session"]>>;
const STALE = 6 * 60_000;

describe("console accounts and permissions", () => {
  let fixture: OwnerAuthFixture;
  let owner: Session;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    fixture = await ownerAuthFixture();
    // The real infrastructure engine serves the lifecycle and domain views members may read.
    const infrastructure = new InfrastructureEngine(fixture.store);
    app = createApp(
      fixture.core,
      loadConfiguration({ GODSEYE_MODE: "local", GODSEYE_CONSOLE_PORT: "4300" }),
      fixture.identity,
      infrastructure.foundation,
      undefined,
      infrastructure,
    );
    owner = await fixture.session();
  });
  afterEach(async () => {
    await fixture.close();
  });

  function call(session: Session, path: string, method = "GET", body?: unknown) {
    return app.request(new URL(`/api/v1${path}`, fixture.origin), {
      method,
      headers: fixture.headers({ cookie: session.cookie, "idempotency-key": randomUUID() }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function project(slug: string) {
    const response = await call(owner, "/projects", "POST", { ...projectInput, slug, name: slug });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: string; revision: number };
  }
  async function account(
    by: Session,
    role: "admin" | "member",
    grants: { projectId: string; role: "viewer" | "editor" }[] = [],
  ) {
    const response = await call(by, "/accounts", "POST", { name: `Compte ${role}`, role, grants });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as {
      account: { id: string; role: string; revision: number; pending: boolean; grants: unknown[] };
      invitation: { ticket: string; expiresAt: string };
    };
  }
  const memberSession = (id: string, age = 0) => fixture.session(age, id);
  async function enroll(userId: string) {
    await fixture.store.db.insert(schema.ownerPasskey).values({
      id: randomUUID(),
      name: "Fixture key",
      publicKey: "fixture",
      userId,
      credentialID: randomUUID(),
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: new Date(),
    });
  }
  const registerOptions = (ticket: string) =>
    fixture.authRequest(`/passkey/generate-register-options?context=${encodeURIComponent(ticket)}`);

  it("T-ACC-01 creates an account only with a recent passkey and returns a single-use invitation", async () => {
    const stale = await fixture.session(STALE);
    const refused = await call(stale, "/accounts", "POST", { name: "Alice", role: "member" });
    expect(refused.status).toBe(403);
    const created = await account(owner, "member");
    expect(created.account).toMatchObject({ role: "member", status: "active", pending: true });
    expect(created.invitation.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(created.invitation.expiresAt) - Date.now()).toBeGreaterThan(71 * 3600_000);
    const listed = await (await call(owner, "/accounts")).json();
    expect(JSON.stringify(listed)).not.toContain(created.invitation.ticket);
    expect(listed.accounts.map((row: { role: string }) => row.role)).toEqual(["owner", "member"]);
  });

  it("T-ACC-02 resolves an invitation only for a pending, active account before expiry", async () => {
    const created = await account(owner, "member");
    expect((await registerOptions(created.invitation.ticket)).status).toBe(200);
    await enroll(created.account.id);
    expect((await registerOptions(created.invitation.ticket)).status).toBe(401);
    const other = await account(owner, "member");
    fixture.advanceClock(72 * 3600_000 + 1);
    expect((await registerOptions(other.invitation.ticket)).status).toBe(401);
  });

  it("T-ACC-03 never lets an invitation enroll the owner or an owner ticket enroll a member", async () => {
    const created = await account(owner, "member");
    await fixture.store.db
      .update(schema.ownerVerification)
      .set({ value: fixture.identity.ownerId })
      .where(eq(schema.ownerVerification.value, created.account.id));
    expect((await registerOptions(created.invitation.ticket)).status).toBe(401);
  });

  it("T-ACC-04 shows a member only its granted projects", async () => {
    const granted = await project("granted");
    const hidden = await project("hidden");
    const { account: member } = await account(owner, "member", [
      { projectId: granted.id, role: "viewer" },
    ]);
    const session = await memberSession(member.id);
    const list = await (await call(session, "/projects")).json();
    expect(list.map((row: { id: string }) => row.id)).toEqual([granted.id]);
    expect((await call(session, `/projects/${granted.id}`)).status).toBe(200);
    expect((await call(session, `/projects/${granted.id}/lifecycle`)).status).toBe(200);
    expect((await call(session, `/projects/${granted.id}/domains`)).status).toBe(200);
    expect((await call(session, `/projects/${hidden.id}`)).status).toBe(403);
    expect((await call(session, `/projects/${hidden.id}/lifecycle`)).status).toBe(403);
  });

  it("T-ACC-05 lets an editor change project metadata but not a viewer", async () => {
    const target = await project("shared");
    const viewer = await account(owner, "member", [{ projectId: target.id, role: "viewer" }]);
    const editor = await account(owner, "member", [{ projectId: target.id, role: "editor" }]);
    const update = { name: "Renamed", description: "", expectedRevision: target.revision };
    const asViewer = await memberSession(viewer.account.id);
    expect((await call(asViewer, `/projects/${target.id}`, "PUT", update)).status).toBe(403);
    const asEditor = await memberSession(editor.account.id);
    const changed = await call(asEditor, `/projects/${target.id}`, "PUT", update);
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ name: "Renamed" });
    const validate = { action: "project.validate", expectedRevision: target.revision + 1 };
    expect(
      (await call(asViewer, `/projects/${target.id}/operations`, "POST", validate)).status,
    ).toBe(403);
    expect(
      (await call(asEditor, `/projects/${target.id}/operations`, "POST", validate)).status,
    ).toBe(201);
    // Repository and lifecycle commands stay with the owner and administrators.
    const repository = await call(asEditor, `/projects/${target.id}/repository`, "PUT", {});
    expect(repository.status).toBe(403);
    const suspend = await call(asEditor, `/projects/${target.id}/lifecycle/suspend`, "POST", {});
    expect(suspend.status).toBe(403);
  });

  it("T-ACC-06 refuses members every platform and administration endpoint", async () => {
    const target = await project("scoped");
    const { account: member } = await account(owner, "member", [
      { projectId: target.id, role: "editor" },
    ]);
    const session = await memberSession(member.id);
    for (const path of [
      "/overview",
      "/operations",
      "/audit",
      "/ci/runs",
      "/delivery",
      "/accounts",
      "/usage",
      `/projects/${target.id}/exports/${randomUUID()}`,
      `/projects/${target.id}/environments/${randomUUID()}/backend`,
    ]) {
      const response = await call(session, path);
      expect(response.status, path).toBe(403);
    }
    const create = await call(session, "/projects", "POST", { ...projectInput, slug: "nope" });
    expect(create.status).toBe(403);
    const invite = await call(session, "/accounts", "POST", { name: "Mallory", role: "admin" });
    expect(invite.status).toBe(403);
  });

  it("T-ACC-07 applies grant changes and suspension on the very next request", async () => {
    const target = await project("revocable");
    const created = await account(owner, "member", [{ projectId: target.id, role: "viewer" }]);
    const session = await memberSession(created.account.id);
    expect((await call(session, `/projects/${target.id}`)).status).toBe(200);
    const updated = await call(owner, `/accounts/${created.account.id}`, "PUT", {
      name: "Compte member",
      email: null,
      role: "member",
      grants: [],
      expectedRevision: created.account.revision,
    });
    expect(updated.status).toBe(200);
    expect((await call(session, `/projects/${target.id}`)).status).toBe(403);
    const suspended = await call(owner, `/accounts/${created.account.id}/suspend`, "POST", {
      expectedRevision: created.account.revision + 1,
    });
    expect(suspended.status).toBe(200);
    expect(await suspended.json()).toMatchObject({ status: "suspended", sessions: 0 });
    expect((await call(session, "/projects")).status).toBe(401);
    expect(await fixture.identity.actor(session.headers)).toBeNull();
    const reactivated = await call(owner, `/accounts/${created.account.id}/reactivate`, "POST", {
      expectedRevision: created.account.revision + 2,
    });
    expect(await reactivated.json()).toMatchObject({ status: "active" });
    // The revoked session does not come back with the account.
    expect((await call(session, "/projects")).status).toBe(401);
  });

  it("T-ACC-08 gives administrators the platform but only member administration", async () => {
    const { account: admin } = await account(owner, "admin");
    const { account: peer } = await account(owner, "admin");
    const session = await memberSession(admin.id);
    expect((await call(session, "/overview")).status).toBe(200);
    expect((await call(session, "/accounts")).status).toBe(200);
    const member = await account(session, "member");
    expect(member.account.role).toBe("member");
    const promote = await call(session, "/accounts", "POST", { name: "Eve", role: "admin" });
    expect(promote.status).toBe(403);
    const editPeer = await call(session, `/accounts/${peer.id}/suspend`, "POST", {
      expectedRevision: 0,
    });
    expect(editPeer.status).toBe(403);
    const editOwner = await call(session, `/accounts/${fixture.identity.ownerId}/suspend`, "POST", {
      expectedRevision: 0,
    });
    expect(await editOwner.json()).toMatchObject({ error: { code: "OWNER_ACCOUNT_PROTECTED" } });
    const escalate = await call(session, `/accounts/${member.account.id}`, "PUT", {
      name: "Escalated",
      email: null,
      role: "admin",
      grants: [],
      expectedRevision: 0,
    });
    expect(escalate.status).toBe(403);
    const self = await call(owner, `/accounts/${fixture.identity.ownerId}/remove`, "POST", {
      expectedRevision: 0,
    });
    expect(self.status).toBe(403);
  });

  it("T-ACC-09 replays an account creation by key and refuses different parameters", async () => {
    const key = randomUUID();
    const send = (name: string) =>
      fixture.request("/api/v1/accounts", {
        method: "POST",
        headers: { cookie: owner.cookie, "idempotency-key": key },
        body: JSON.stringify({ name, role: "member" }),
      });
    const first = await (await send("Bob")).json();
    const replay = await send("Bob");
    expect(replay.status).toBe(201);
    const second = await replay.json();
    expect(second.account.id).toBe(first.account.id);
    expect(second.invitation.ticket).not.toBe(first.invitation.ticket);
    // Only the latest link of an account stays valid.
    expect((await registerOptions(first.invitation.ticket)).status).toBe(401);
    expect((await registerOptions(second.invitation.ticket)).status).toBe(200);
    expect((await send("Carol")).status).toBe(409);
  });

  it("T-ACC-10 protects account edits with revisions and validates grants", async () => {
    const created = await account(owner, "member");
    const stale = await call(owner, `/accounts/${created.account.id}`, "PUT", {
      name: "Stale",
      email: null,
      role: "member",
      grants: [],
      expectedRevision: 7,
    });
    expect(stale.status).toBe(409);
    const unknown = await call(owner, `/accounts/${created.account.id}`, "PUT", {
      name: "Unknown",
      email: null,
      role: "member",
      grants: [{ projectId: randomUUID(), role: "viewer" }],
      expectedRevision: 0,
    });
    expect(await unknown.json()).toMatchObject({ error: { code: "PROJECT_NOT_FOUND" } });
    const adminGrants = await call(owner, "/accounts", "POST", {
      name: "Grantful",
      role: "admin",
      grants: [{ projectId: randomUUID(), role: "viewer" }],
    });
    expect(adminGrants.status).toBe(422);
  });

  it("T-ACC-11 resets access by revoking every passkey and session before a new invitation", async () => {
    const created = await account(owner, "member");
    await enroll(created.account.id);
    const session = await memberSession(created.account.id);
    const plain = await call(owner, `/accounts/${created.account.id}/invitation`, "POST", {
      expectedRevision: 0,
    });
    expect(await plain.json()).toMatchObject({ error: { code: "ACCOUNT_ENROLLED" } });
    const reset = await call(owner, `/accounts/${created.account.id}/invitation`, "POST", {
      expectedRevision: 0,
      resetAccess: true,
    });
    expect(reset.status).toBe(200);
    const body = await reset.json();
    expect(body.account).toMatchObject({ pending: true, passkeys: 0, sessions: 0 });
    expect(await fixture.identity.actor(session.headers)).toBeNull();
    expect((await registerOptions(body.invitation.ticket)).status).toBe(200);
  });

  it("T-ACC-12 removes an account with its credentials and audits without secrets", async () => {
    const created = await account(owner, "member");
    const session = await memberSession(created.account.id);
    const removed = await call(owner, `/accounts/${created.account.id}/remove`, "POST", {
      expectedRevision: 0,
    });
    expect(await removed.json()).toEqual({ removed: true });
    expect(await fixture.identity.actor(session.headers)).toBeNull();
    expect((await registerOptions(created.invitation.ticket)).status).toBe(401);
    const list = await (await call(owner, "/accounts")).json();
    expect(list.accounts).toHaveLength(1);
    const audit = JSON.stringify(await (await call(owner, "/audit")).json());
    expect(audit).toContain("account.created");
    expect(audit).toContain("account.removed");
    expect(audit).not.toContain(created.invitation.ticket);
  });

  it("T-ACC-13 reports the account, its role and its access in the session status", async () => {
    const target = await project("visible");
    const { account: member } = await account(owner, "member", [
      { projectId: target.id, role: "editor" },
    ]);
    const session = await memberSession(member.id);
    const status = await (await call(session, "/owner/session")).json();
    expect(status).toMatchObject({
      authenticated: true,
      account: { id: member.id, role: "member" },
      access: {
        role: "member",
        platform: false,
        manageAccounts: false,
        manageAdmins: false,
        projects: [{ projectId: target.id, role: "editor" }],
      },
    });
    const own = await (await call(owner, "/owner/session")).json();
    expect(own.access).toMatchObject({ role: "owner", platform: true, manageAdmins: true });
  });

  it("T-ACC-14 scopes self-service security and profile to the signed-in account", async () => {
    const { account: member } = await account(owner, "member");
    const session = await memberSession(member.id);
    const security = await (await call(session, "/owner/security")).json();
    expect(security.sessions.map((row: { id: string }) => row.id)).toEqual([session.id]);
    const foreign = await call(session, `/owner/sessions/${owner.id}/revoke`, "POST", {});
    expect(foreign.status).toBe(200);
    expect(await fixture.identity.actor(owner.headers)).not.toBeNull();
    const renamed = await call(session, "/owner/profile", "PUT", { name: "Dana" });
    expect(await renamed.json()).toMatchObject({ id: member.id, name: "Dana", role: "member" });
  });

  it("T-ACC-15 keeps pending invitations through an owner recovery", async () => {
    const created = await account(owner, "member");
    await fixture.identity.prepareEnrollment("recover");
    expect((await registerOptions(created.invitation.ticket)).status).toBe(200);
  });

  it("T-ACC-16 lists only existing operations in the member allowlist", () => {
    const operations = new Map(
      CONTROL_HTTP_ENDPOINTS.map((endpoint) => [endpoint.operationId, endpoint.path]),
    );
    for (const [operationId, rule] of Object.entries(MEMBER_ENDPOINTS)) {
      expect(operations.has(operationId), operationId).toBe(true);
      if (rule === "viewer" || rule === "editor")
        expect(operations.get(operationId), operationId).toMatch(/^\/projects\/:id(\/|$)/);
    }
  });
});
