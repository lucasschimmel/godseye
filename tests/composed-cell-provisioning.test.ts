import { randomUUID } from "node:crypto";
import type { ProvisionCellInput } from "@godseye/contracts";
import { schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { provisionClaimAllowed } from "../packages/core/src/cell-provisioning.js";
import { DomainError } from "../packages/core/src/errors.js";
import { InfrastructureEngine } from "../packages/core/src/infrastructure.js";
import { fixtureWorkload } from "./infra-helpers.js";
import { type DatabaseFixture, databaseFixture, fixtureProfile } from "./pg-helpers.js";

describe("composed cell admission", () => {
  let fixture: DatabaseFixture;
  let infrastructure: InfrastructureEngine;
  let budgetMatch: ReturnType<typeof eq>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-11T12:00:00.000Z"));
    fixture = await databaseFixture();
    infrastructure = new InfrastructureEngine(fixture.store, {
      ...fixture.configuration,
      cellRuntime: {
        available: async () => true,
        ensure: async () => ({ identity: "fixture", jobs: "fixture" }),
        stop: async () => {},
      },
    });
    budgetMatch = eq(schema.budgetAccounts.projectId, fixture.project.id);
  });

  afterEach(async () => {
    await fixture?.store.close();
    vi.useRealTimers();
  });

  async function prepare(backendRevision = 0) {
    const { project, development, freshOwner } = fixture;
    const scope = {
      projectId: project.id,
      environmentId: development.id,
      expectedProjectRevision: project.revision,
    };
    const actor = freshOwner();
    const [application, database] = await Promise.all([
      infrastructure.prepare(actor, { ...scope, workload: fixtureWorkload }, randomUUID()),
      infrastructure.database.prepare(
        actor,
        {
          ...scope,
          expectedEnvironmentRevision: development.revision,
          profile: fixtureProfile,
        },
        randomUUID(),
      ),
    ]);
    const input: ProvisionCellInput = {
      application: { preparationId: application.id, expectedHash: application.hash },
      database: { preparationId: database.id, expectedHash: database.hash },
      backend: {
        expectedRevision: backendRevision,
        expectedProjectRevision: project.revision,
        expectedEnvironmentRevision: development.revision,
        configuration: {
          enabled: true,
          registrationEnabled: true,
          allowedOrigins: ["http://127.0.0.1:49102"],
          maxFileMiB: 1,
          storageMiB: 8,
          maxFiles: 50,
          eventRetention: 100,
        },
      },
      job: {
        expectedEnvironmentRevision: development.revision,
        name: "archive",
        handler: "application.archive",
        trigger: { kind: "event", eventType: "file.created" },
        effectPolicy: "idempotent",
        limits: { maxConcurrent: 1, maxAttempts: 2, timeoutSeconds: 30, retentionDays: 1 },
      },
    };
    return { input, application, database };
  }

  async function refresh() {
    const actor = fixture.freshOwner();
    const current = await infrastructure.overview(actor);
    await infrastructure.refreshInventory(
      actor,
      { expectedRevision: current.observationRevision },
      randomUUID(),
    );
  }

  async function failStaging() {
    vi.spyOn(infrastructure.database, "admit").mockRejectedValueOnce(
      new DomainError("BUDGET_EXCEEDED", "Previous admission failure", 409),
    );
    const first = await prepare();
    const key = randomUUID();
    await expect(
      infrastructure.cells.provision(fixture.freshOwner(), first.input, key),
    ).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    return { ...first, key };
  }

  it("initializes a missing account at zero and reserves both children without paid capacity", async () => {
    await fixture.store.db.delete(schema.budgetAccounts).where(budgetMatch);
    const { input, application, database } = await prepare();

    await expect(
      infrastructure.cells.provision(fixture.freshOwner(), input, randomUUID()),
    ).resolves.toMatchObject({
      id: application.allocationId,
      databaseAllocationId: database.allocationId,
      state: "queued",
    });
    const accounts = await fixture.store.db.select().from(schema.budgetAccounts).where(budgetMatch);
    expect(accounts).toMatchObject([{ limitMicros: 0, reservedMicros: 0, spentMicros: 0 }]);
  });

  it("requires a fresh pair before replacing a failed unallocated intent and refuses its old receipt", async () => {
    await fixture.store.db
      .update(schema.budgetAccounts)
      .set({ limitMicros: 17 })
      .where(budgetMatch);
    const first = await failStaging();
    const sameObservation = await prepare(1);
    const actor = fixture.freshOwner();

    await expect(
      infrastructure.cells.provision(actor, sameObservation.input, randomUUID()),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    await refresh();
    const second = await prepare(1);
    await expect(
      infrastructure.cells.provision(actor, first.input, first.key),
    ).rejects.toMatchObject({ code: "OBSERVATION_CHANGED" });
    await expect(
      infrastructure.cells.provision(actor, second.input, randomUUID()),
    ).resolves.toMatchObject({ id: second.application.allocationId, state: "queued" });
    await expect(
      infrastructure.cells.provision(actor, first.input, first.key),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    const accounts = await fixture.store.db.select().from(schema.budgetAccounts).where(budgetMatch);
    expect(accounts).toMatchObject([{ limitMicros: 17, reservedMicros: 0, spentMicros: 0 }]);
  });

  it("abandons a failed unallocated staging, keeps its plans unclaimable and frees the environment", async () => {
    const first = await failStaging();
    const actor = fixture.freshOwner();
    const id = first.application.allocationId;
    const claimable = (targetId: string, adapterId: string) =>
      provisionClaimAllowed(fixture.store.db, {
        adapterId,
        targetId,
        environmentId: fixture.development.id,
      } as Parameters<typeof provisionClaimAllowed>[1]);

    expect(await claimable(first.database.id, "local.database")).toBe(false);
    const key = randomUUID();
    await expect(
      infrastructure.cells.transition(actor, id, { action: "abandon" }, key),
    ).resolves.toMatchObject({ state: "released", errorCode: "ABANDONED" });
    await expect(
      infrastructure.cells.transition(actor, id, { action: "abandon" }, key),
    ).resolves.toMatchObject({ state: "released", errorCode: "ABANDONED" });
    expect(await claimable(first.database.id, "local.database")).toBe(false);
    expect(await claimable(first.application.id, "local.infrastructure")).toBe(false);

    await refresh();
    const second = await prepare(1);
    await expect(
      infrastructure.cells.provision(actor, second.input, randomUUID()),
    ).resolves.toMatchObject({ id: second.application.allocationId, state: "queued" });
    // The abandoned intent's preparations are superseded: their plans can never be claimed.
    expect(await claimable(first.database.id, "local.database")).toBe(false);
    expect(await claimable(second.database.id, "local.database")).toBe(true);
  });

  it("refuses to abandon a cell whose staging completed", async () => {
    const { input, application } = await prepare();
    const actor = fixture.freshOwner();
    await infrastructure.cells.provision(actor, input, randomUUID());
    await expect(
      infrastructure.cells.transition(
        actor,
        application.allocationId,
        { action: "abandon" },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "LIFECYCLE_BLOCKED" });
  });

  it("refuses a release without suspended PostgreSQL and leaves the cell where it was", async () => {
    const { input, application } = await prepare();
    const actor = fixture.freshOwner();
    await infrastructure.cells.provision(actor, input, randomUUID());
    const id = application.allocationId;
    await fixture.store.db
      .update(schema.cellProvisioning)
      .set({ state: "stopped" })
      .where(eq(schema.cellProvisioning.id, id));
    await expect(
      infrastructure.cells.transition(actor, id, { action: "release" }, randomUUID()),
    ).rejects.toMatchObject({ code: "LIFECYCLE_BLOCKED" });
    const [row] = await fixture.store.db
      .select({ state: schema.cellProvisioning.state })
      .from(schema.cellProvisioning)
      .where(eq(schema.cellProvisioning.id, id));
    expect(row?.state).toBe("stopped");
  });

  it("refuses replacement when PostgreSQL was already reserved", async () => {
    const first = await failStaging();
    const actor = fixture.freshOwner();
    await infrastructure.database.admit(
      actor,
      { ...first.input.database, intent: "provision" },
      randomUUID(),
    );
    await refresh();
    const second = await prepare(1);
    await expect(
      infrastructure.cells.provision(actor, second.input, randomUUID()),
    ).rejects.toMatchObject({ code: "ENVIRONMENT_ALLOCATED" });
  });
});
