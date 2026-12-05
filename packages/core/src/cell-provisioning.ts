import {
  type CellLifecycleRequestInput,
  CellProvision,
  type ComposedCellTransitionInput,
  type ProvisionCellInput,
} from "@godseye/contracts";
import { type DatabaseAccess, type Store, schema } from "@godseye/store";
import { and, eq, inArray } from "drizzle-orm";
import { configureBackend } from "./backend-configuration.js";
import type { DatabaseEngine } from "./database.js";
import { databasePreparationFor } from "./database-state.js";
import { DomainError } from "./errors.js";
import { assertFresh, foundationState, recordRequest, requestFor } from "./foundation-data.js";
import { inventoryFor, observationReasons, preparationFor } from "./infra-state.js";
import type { JobEngine } from "./jobs.js";
import { appendAudit, fingerprint, write } from "./journal.js";
import type { Actor } from "./policy.js";

type Row = typeof schema.cellProvisioning.$inferSelect;
type Operation = Pick<Row, "id" | "projectId" | "environmentId" | "databaseAllocationId"> & {
  backendRevision: number;
  jobId: string;
};

/** Server-owned attachment for an application identity and a live job worker. */
export interface CellRuntimeProvider {
  /** A read-only preflight checks whether the provider can host the exact environment. */
  available(scope: Pick<Operation, "projectId" | "environmentId">): Promise<boolean>;
  /** Recoverable, idempotent activation keyed by the cell allocation. */
  ensure(scope: Operation): Promise<{ identity: string; jobs: string }>;
  stop(environmentId: string): Promise<void>;
}

/** Error code of a failed, never-allocated cell intent that the owner abandoned. */
export const CELL_ABANDONED = "ABANDONED";

/**
 * A composed environment's application and database plans may only be claimed for the cell's
 * current preparations once staging completed. Plans of a superseded or abandoned intent stay
 * unclaimable forever, so they can never provision resources for an intent nobody tracks.
 */
export async function provisionClaimAllowed(
  tx: DatabaseAccess,
  plan: typeof schema.executionPlans.$inferSelect,
) {
  if (!["local.infrastructure", "local.database"].includes(plan.adapterId)) return true;
  const [row] = await tx
    .select({
      state: schema.cellProvisioning.state,
      errorCode: schema.cellProvisioning.errorCode,
      applicationPreparationId: schema.cellProvisioning.applicationPreparationId,
      databasePreparationId: schema.cellProvisioning.databasePreparationId,
    })
    .from(schema.cellProvisioning)
    .where(eq(schema.cellProvisioning.environmentId, plan.environmentId));
  if (!row) return true;
  if ([row.applicationPreparationId, row.databasePreparationId].includes(plan.targetId))
    return row.state !== "preparing" && row.errorCode !== CELL_ABANDONED;
  // Lifecycle plans of a live cell target allocations, not preparations: only a plan that targets
  // another preparation of this environment belongs to a superseded intent.
  const preparation =
    plan.adapterId === "local.infrastructure"
      ? schema.infrastructurePreparations
      : schema.databasePreparations;
  const [stale] = await tx
    .select({ id: preparation.id })
    .from(preparation)
    .where(
      and(eq(preparation.id, plan.targetId), eq(preparation.environmentId, plan.environmentId)),
    );
  // Once the cell is released (or abandoned) the environment is free for new standalone work.
  return !stale || row.state === "released";
}

const rowView = (row: Row) =>
  CellProvision.parse({
    id: row.id,
    projectId: row.projectId,
    environmentId: row.environmentId,
    databaseAllocationId: row.databaseAllocationId,
    state: row.state,
    errorCode: row.errorCode,
  });

async function initializeFreeCellBudget(tx: DatabaseAccess, projectId: string) {
  await tx
    .insert(schema.budgetAccounts)
    .values({ projectId, limitMicros: 0, reservedMicros: 0, spentMicros: 0, revision: 0 })
    .onConflictDoNothing({ target: schema.budgetAccounts.projectId });
  const [account] = await tx
    .select()
    .from(schema.budgetAccounts)
    .where(eq(schema.budgetAccounts.projectId, projectId));
  if (!account || account.reservedMicros + account.spentMicros > account.limitMicros)
    throw new DomainError("BUDGET_EXCEEDED", "The project cannot reserve a zero-cost cell", 409);
}

async function assertUnusedCellEnvironment(tx: DatabaseAccess, environmentId: string) {
  const allocations = await Promise.all([
    tx
      .select({ id: schema.infrastructureAllocations.id })
      .from(schema.infrastructureAllocations)
      .where(eq(schema.infrastructureAllocations.environmentId, environmentId))
      .limit(1),
    tx
      .select({ id: schema.databaseAllocations.id })
      .from(schema.databaseAllocations)
      .where(eq(schema.databaseAllocations.environmentId, environmentId))
      .limit(1),
  ]);
  if (allocations.some((records) => records.length))
    throw new DomainError(
      "ENVIRONMENT_ALLOCATED",
      "Composed admission requires unused preparations",
      409,
    );
}

async function assertCurrentCellPreparations(
  tx: DatabaseAccess,
  application: Awaited<ReturnType<typeof preparationFor>>,
  database: Awaited<ReturnType<typeof databasePreparationFor>>,
  now: Date,
) {
  const inventory = await inventoryFor(tx);
  if (!inventory.desired || observationReasons(inventory.observation, now).length)
    throw new DomainError("CAPABILITY_UNAVAILABLE", "Fresh qualified capacity is required", 503);
  if (
    [application, database].some(
      (item) =>
        item.inventoryRevision !== inventory.revision ||
        item.observationRevision !== inventory.observationRevision,
    )
  )
    throw new DomainError(
      "OBSERVATION_CHANGED",
      "Both preparations must match current measurements",
      409,
    );
}

export class CellProvisioner {
  private readonly activating = new Set<string>();
  constructor(
    private readonly dependencies: {
      store: Store;
      now: () => Date;
      database: Pick<DatabaseEngine, "admit">;
      jobs: Pick<JobEngine, "registerDefinition">;
      application: (
        actor: Actor,
        input: ProvisionCellInput["application"],
        key: string,
      ) => Promise<unknown>;
      changeApplication(
        actor: Actor,
        id: string,
        input: CellLifecycleRequestInput,
        key: string,
      ): Promise<unknown>;
      runtime?: CellRuntimeProvider;
    },
  ) {}

  private fresh(actor: Actor) {
    assertFresh(actor, foundationState(this.dependencies.store, { now: this.dependencies.now }));
  }

  private async intent(actor: Actor, input: ProvisionCellInput, key: string) {
    const { store, now, runtime } = this.dependencies;
    const application = await preparationFor(store.db, input.application.preparationId);
    const database = await databasePreparationFor(store.db, input.database.preparationId);
    if (
      application.hash !== input.application.expectedHash ||
      database.hash !== input.database.expectedHash ||
      application.projectId !== database.projectId ||
      application.environmentId !== database.environmentId ||
      database.expectedProjectRevision !== input.backend.expectedProjectRevision ||
      application.expectedProjectRevision !== input.backend.expectedProjectRevision ||
      database.expectedEnvironmentRevision !== input.backend.expectedEnvironmentRevision ||
      database.expectedEnvironmentRevision !== input.job.expectedEnvironmentRevision ||
      !input.backend.configuration.enabled
    )
      throw new DomainError(
        "PLAN_TAMPERED",
        "Every component must bind the exact prepared project environment",
        409,
      );
    if (!runtime || !(await runtime.available(application)))
      throw new DomainError(
        "CAPABILITY_UNAVAILABLE",
        "Application identity and jobs runtime is unavailable for this environment",
        503,
      );
    const intentHash = fingerprint({ actorId: actor.id, input });
    return write(store, async (tx) => {
      this.fresh(actor);
      const receipt = await requestFor(tx, actor, key, "cell.provisioning", input);
      const [existing] = await tx
        .select()
        .from(schema.cellProvisioning)
        .where(eq(schema.cellProvisioning.environmentId, application.environmentId));
      if (receipt.existing && receipt.existing.resourceId !== existing?.id)
        throw new DomainError("REVISION_CONFLICT", "The recorded cell intent was superseded", 409);
      if (existing?.intentHash === intentHash) {
        if (existing.state === "preparing") {
          await assertCurrentCellPreparations(tx, application, database, now());
          await initializeFreeCellBudget(tx, application.projectId);
        }
        if (!receipt.existing)
          await recordRequest(
            tx,
            foundationState(store, { now }),
            key,
            receipt.digest,
            existing.id,
            "cell.provisioning",
          );
        return existing;
      }
      await assertCurrentCellPreparations(tx, application, database, now());
      await assertUnusedCellEnvironment(tx, application.environmentId);
      const abandoned = existing?.state === "released" && existing.errorCode === CELL_ABANDONED;
      if (existing && !abandoned) {
        if (existing.state !== "preparing" || !existing.errorCode)
          throw new DomainError("REVISION_CONFLICT", "The cell already has an active intent", 409);
        const previous = await Promise.all([
          preparationFor(tx, existing.applicationPreparationId),
          databasePreparationFor(tx, existing.databasePreparationId),
        ]);
        if (previous.some((item) => item.observationRevision >= application.observationRevision))
          throw new DomainError(
            "REVISION_CONFLICT",
            "The cell needs two new preparations after a staging failure",
            409,
          );
      }
      await initializeFreeCellBudget(tx, application.projectId);
      const values = {
        id: application.allocationId,
        projectId: application.projectId,
        environmentId: application.environmentId,
        applicationPreparationId: application.id,
        databasePreparationId: database.id,
        databaseAllocationId: database.allocationId,
        intentHash,
        state: "preparing" as const,
        errorCode: null,
        updatedAt: now(),
      };
      const [row] = existing
        ? await tx
            .update(schema.cellProvisioning)
            .set(values)
            .where(
              and(
                eq(schema.cellProvisioning.id, existing.id),
                eq(schema.cellProvisioning.state, existing.state),
              ),
            )
            .returning()
        : await tx.insert(schema.cellProvisioning).values(values).returning();
      if (existing && row)
        await appendAudit(
          tx,
          actor,
          row.projectId,
          "cell.provisioning.reprepared",
          `Cell ${row.id} supersedes unallocated failed intent ${existing.id}`,
        );
      if (!row)
        throw new DomainError("JOURNAL_INCONSISTENT", "Cell intent could not be recorded", 500);
      await recordRequest(
        tx,
        foundationState(store, { now }),
        key,
        receipt.digest,
        row.id,
        "cell.provisioning",
      );
      await appendAudit(tx, actor, row.projectId, "cell.provisioning.intended", `Cell ${row.id}`);
      return row;
    });
  }

  async provision(actor: Actor, input: ProvisionCellInput, idempotencyKey: string) {
    this.fresh(actor);
    const { store, now, jobs, database, application } = this.dependencies;
    const row = await this.intent(actor, input, idempotencyKey);
    if (row.state !== "preparing") return rowView(row);
    const { projectId, environmentId } = row;
    const key = (phase: string) => `cell:${row.intentHash}:${phase}`;
    try {
      const backend = await configureBackend(
        store,
        actor,
        projectId,
        environmentId,
        input.backend,
        key("backend"),
      );
      const job = await jobs.registerDefinition(
        actor,
        { ...input.job, projectId, environmentId },
        key("job"),
      );
      await database.admit(actor, { ...input.database, intent: "provision" }, key("database"));
      await application(actor, input.application, key("application"));
      await write(store, async (tx) => {
        await tx
          .update(schema.cellProvisioning)
          .set({
            state: "queued",
            backendRevision: backend.revision,
            jobId: job.id,
            errorCode: null,
            updatedAt: now(),
          })
          .where(
            and(
              eq(schema.cellProvisioning.id, row.id),
              eq(schema.cellProvisioning.state, "preparing"),
            ),
          );
      });
    } catch (error) {
      const code = error instanceof DomainError ? error.code : "STAGING_FAILED";
      await store.db
        .update(schema.cellProvisioning)
        .set({ errorCode: code, updatedAt: now() })
        .where(
          and(
            eq(schema.cellProvisioning.id, row.id),
            eq(schema.cellProvisioning.state, "preparing"),
          ),
        );
      if (error instanceof DomainError) throw error;
      throw new DomainError(
        code,
        "The composed preparation can be retried without duplicate admission",
        503,
      );
    }
    return this.view(actor, row.id);
  }

  async view(actor: Actor, id: string) {
    this.fresh(actor);
    const [row] = await this.dependencies.store.db
      .select()
      .from(schema.cellProvisioning)
      .where(eq(schema.cellProvisioning.id, id));
    if (!row) throw new DomainError("NOT_FOUND", "Composed cell operation not found", 404);
    return rowView(row);
  }

  async transition(actor: Actor, id: string, input: ComposedCellTransitionInput, key: string) {
    this.fresh(actor);
    if (this.activating.has(id))
      throw new DomainError(
        "LIFECYCLE_BLOCKED",
        "Cell lifecycle reconciliation is in progress",
        409,
      );
    this.activating.add(id);
    try {
      return await this.applyTransition(actor, id, input, key);
    } finally {
      this.activating.delete(id);
    }
  }

  private async applyTransition(
    actor: Actor,
    id: string,
    input: ComposedCellTransitionInput,
    key: string,
  ) {
    const { store, now, runtime, database, changeApplication } = this.dependencies;
    if (!runtime)
      throw new DomainError("CAPABILITY_UNAVAILABLE", "Composed runtime is unavailable", 503);
    const { action } = input;
    if (action === "abandon") return this.abandon(actor, id, key);
    const pending = { stop: "stopping", resume: "resuming", release: "releasing" } as const;
    const row = await write(store, async (tx) => {
      this.fresh(actor);
      const [existing] = await tx
        .select()
        .from(schema.cellProvisioning)
        .where(eq(schema.cellProvisioning.id, id));
      if (!existing) throw new DomainError("NOT_FOUND", "Composed cell operation not found", 404);
      const receipt = await requestFor(tx, actor, key, "cell.provisioning.transition", {
        id,
        action,
      });
      if (receipt.existing)
        return existing.transitionKey === key && existing.state === pending[action]
          ? existing
          : null;
      const redrive = existing.state === pending[action] && existing.transitionKey !== null;
      if (!redrive && existing.state !== (action === "stop" ? "ready" : "stopped"))
        throw new DomainError(
          "LIFECYCLE_BLOCKED",
          "Composed cell is outside the lifecycle transition state",
          409,
        );
      // Preconditions are checked before the pending state is written: a refused release must
      // leave the cell stopped, not stranded in "releasing".
      if (action === "release") {
        const [allocation] = await tx
          .select({ state: schema.databaseAllocations.state })
          .from(schema.databaseAllocations)
          .where(eq(schema.databaseAllocations.id, existing.databaseAllocationId));
        if (allocation?.state !== "suspended")
          throw new DomainError(
            "LIFECYCLE_BLOCKED",
            "PostgreSQL must be suspended before releasing the cell",
            409,
          );
      }
      // A transition left pending by an interrupted request is driven again under its original
      // key, so every child step stays idempotent instead of the cell being stuck.
      if (redrive) {
        await recordRequest(
          tx,
          foundationState(store, { now }),
          key,
          receipt.digest,
          id,
          "cell.provisioning.transition",
        );
        return existing;
      }
      await tx
        .update(schema.cellProvisioning)
        .set({ state: pending[action], transitionKey: key, errorCode: null, updatedAt: now() })
        .where(eq(schema.cellProvisioning.id, id));
      await recordRequest(
        tx,
        foundationState(store, { now }),
        key,
        receipt.digest,
        id,
        "cell.provisioning.transition",
      );
      await appendAudit(
        tx,
        actor,
        existing.projectId,
        `cell.provisioning.${action}.intended`,
        `Cell ${id}`,
      );
      return { ...existing, transitionKey: key };
    });
    if (!row) return this.view(actor, id);
    // Child steps and the final state update are keyed by the transition's original key.
    const driveKey = row.transitionKey ?? key;
    const application = await preparationFor(store.db, row.applicationPreparationId);
    const postgres = await databasePreparationFor(store.db, row.databasePreparationId);
    const child = (name: string) => `cell:${fingerprint({ id, key: driveKey })}:${name}`;
    if (action !== "resume") await runtime.stop(row.environmentId);
    if (action === "resume")
      await database.admit(
        actor,
        { preparationId: postgres.id, expectedHash: postgres.hash, intent: "resume" },
        child("database"),
      );
    try {
      await changeApplication(
        actor,
        id,
        { action, expectedHash: application.hash },
        child("application"),
      );
    } catch (error) {
      if (
        action === "release" &&
        error instanceof DomainError &&
        error.code === "CELL_DATA_RETAINED"
      )
        await store.db
          .update(schema.cellProvisioning)
          .set({ state: "stopped", errorCode: error.code, updatedAt: now() })
          .where(
            and(
              eq(schema.cellProvisioning.id, id),
              eq(schema.cellProvisioning.transitionKey, driveKey),
            ),
          );
      throw error;
    }
    if (action === "stop")
      await database.admit(
        actor,
        { preparationId: postgres.id, expectedHash: postgres.hash, intent: "suspend" },
        child("database"),
      );
    if (action === "release")
      await store.db
        .update(schema.cellProvisioning)
        .set({ state: "released", errorCode: null, updatedAt: now() })
        .where(
          and(
            eq(schema.cellProvisioning.id, id),
            eq(schema.cellProvisioning.transitionKey, driveKey),
          ),
        );
    return this.view(actor, id);
  }

  /**
   * Owner exit for a failed staging that never allocated anything: the intent becomes released
   * with code ABANDONED, its queued plans stay unclaimable and the environment is free again.
   */
  private async abandon(actor: Actor, id: string, key: string) {
    const { store, now } = this.dependencies;
    await write(store, async (tx) => {
      this.fresh(actor);
      const [existing] = await tx
        .select()
        .from(schema.cellProvisioning)
        .where(eq(schema.cellProvisioning.id, id));
      if (!existing) throw new DomainError("NOT_FOUND", "Composed cell operation not found", 404);
      const receipt = await requestFor(tx, actor, key, "cell.provisioning.transition", {
        id,
        action: "abandon",
      });
      if (receipt.existing) return;
      if (existing.state !== "preparing" || !existing.errorCode)
        throw new DomainError(
          "LIFECYCLE_BLOCKED",
          "Only a failed staging can be abandoned; stop and release a live cell instead",
          409,
        );
      await assertUnusedCellEnvironment(tx, existing.environmentId);
      await tx
        .update(schema.cellProvisioning)
        .set({ state: "released", errorCode: CELL_ABANDONED, transitionKey: key, updatedAt: now() })
        .where(
          and(eq(schema.cellProvisioning.id, id), eq(schema.cellProvisioning.state, "preparing")),
        );
      await recordRequest(
        tx,
        foundationState(store, { now }),
        key,
        receipt.digest,
        id,
        "cell.provisioning.transition",
      );
      await appendAudit(
        tx,
        actor,
        existing.projectId,
        "cell.provisioning.abandoned",
        `Cell ${id} abandoned after ${existing.errorCode}; no allocation existed`,
      );
    });
    return this.view(actor, id);
  }

  async reconcile() {
    const { store, runtime } = this.dependencies;
    if (!runtime) return;
    const rows = await store.db
      .select()
      .from(schema.cellProvisioning)
      .where(
        inArray(schema.cellProvisioning.state, [
          "queued",
          "waiting",
          "interrupted",
          "ready",
          "stopping",
          "resuming",
        ]),
      );
    for (const row of rows) await this.reconcileCell(row, runtime);
  }

  private async reconcileCell(row: Row, runtime: CellRuntimeProvider) {
    const { store, now } = this.dependencies;
    if (this.activating.has(row.id) || row.backendRevision === null || !row.jobId) return;
    this.activating.add(row.id);
    try {
      const [application] = await store.db
        .select()
        .from(schema.infrastructureAllocations)
        .where(eq(schema.infrastructureAllocations.id, row.id));
      const [database] = await store.db
        .select()
        .from(schema.databaseAllocations)
        .where(eq(schema.databaseAllocations.id, row.databaseAllocationId));
      if (row.state === "stopping") {
        if (
          application?.state === "quarantined" &&
          application.cleanupState === "stopped" &&
          database?.state === "suspended"
        )
          await store.db
            .update(schema.cellProvisioning)
            .set({ state: "stopped", updatedAt: now() })
            .where(
              and(
                eq(schema.cellProvisioning.id, row.id),
                eq(schema.cellProvisioning.state, row.state),
              ),
            );
        return;
      }
      if (
        row.state === "resuming" &&
        (application?.state !== "verified" || database?.state !== "ready")
      )
        return;
      const failed = [application?.state, database?.state].some(
        (phase) => phase === "unknown" || phase === "quarantined" || phase === "released",
      );
      if (failed) {
        if (row.state === "ready") await runtime.stop(row.environmentId);
        await store.db
          .update(schema.cellProvisioning)
          .set({ state: "interrupted", errorCode: "CHILD_RECOVERY_REQUIRED", updatedAt: now() })
          .where(
            and(
              eq(schema.cellProvisioning.id, row.id),
              eq(schema.cellProvisioning.state, row.state),
            ),
          );
        return;
      }
      if (application?.state !== "verified" || database?.state !== "ready") {
        if (row.state === "ready") await runtime.stop(row.environmentId);
        if (row.state !== "waiting")
          await store.db
            .update(schema.cellProvisioning)
            .set({ state: "waiting", updatedAt: now() })
            .where(
              and(
                eq(schema.cellProvisioning.id, row.id),
                eq(schema.cellProvisioning.state, row.state),
              ),
            );
        return;
      }
      const evidence = await runtime.ensure({
        ...row,
        backendRevision: row.backendRevision,
        jobId: row.jobId,
      });
      if (!evidence.identity || !evidence.jobs) throw new Error("Cell runtime proof is incomplete");
      if (row.state === "ready") return;
      await write(store, async (tx) => {
        await tx
          .update(schema.cellProvisioning)
          .set({ state: "ready", errorCode: null, updatedAt: now() })
          .where(
            and(
              eq(schema.cellProvisioning.id, row.id),
              eq(schema.cellProvisioning.state, row.state),
            ),
          );
        await appendAudit(
          tx,
          { id: "cell-provisioning", kind: "service", projectIds: [row.projectId] },
          row.projectId,
          "cell.provisioning.ready",
          `Cell ${row.id} runtime evidence ${fingerprint(evidence)}`,
        );
      });
    } catch {
      if (row.state === "ready") await runtime.stop(row.environmentId).catch(() => undefined);
      await store.db
        .update(schema.cellProvisioning)
        .set({ state: "interrupted", errorCode: "RUNTIME_ACTIVATION_FAILED", updatedAt: now() })
        .where(
          and(eq(schema.cellProvisioning.id, row.id), eq(schema.cellProvisioning.state, row.state)),
        );
    } finally {
      this.activating.delete(row.id);
    }
  }
}
