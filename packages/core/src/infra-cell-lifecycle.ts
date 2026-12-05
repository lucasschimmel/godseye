import { randomUUID } from "node:crypto";
import type { CellLifecycleRequestInput } from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { DomainError } from "./errors.js";
import {
  assertCellAdmission,
  currentEpoch,
  environmentFor,
  foundationState,
  recordRequest,
  requestFor,
} from "./foundation-data.js";
import { admissionControlFor } from "./infra-admission.js";
import { allocationView } from "./infra-preparation.js";
import {
  assertInfrastructureFresh,
  type InfrastructureState,
  preparationFor,
  preparationManifest,
} from "./infra-state.js";
import { assertInspection, resourcesFor } from "./infra-steps.js";
import { appendAudit, write } from "./journal.js";
import type { Actor } from "./policy.js";

type Allocation = typeof schema.infrastructureAllocations.$inferSelect;
type Action = CellLifecycleRequestInput["action"];
const releaseActor = "infrastructure.cell-lifecycle";
const denied = (message: string) => new DomainError("LIFECYCLE_BLOCKED", message, 409);
const dataRetained = () =>
  new DomainError("CELL_DATA_RETAINED", "The cell volume contains retained data", 409);
async function allocationFor(tx: DatabaseAccess, id: string) {
  const [row] = await tx
    .select()
    .from(schema.infrastructureAllocations)
    .where(eq(schema.infrastructureAllocations.id, id));
  if (!row) throw new DomainError("NOT_FOUND", "Infrastructure allocation not found", 404);
  return row;
}

async function requireResume(
  state: InfrastructureState,
  tx: DatabaseAccess,
  actor: Actor,
  allocation: Allocation,
  epoch: number,
) {
  const now = state.now();
  const environment = await environmentFor(
    tx,
    actor,
    allocation.projectId,
    allocation.environmentId,
    false,
    false,
    now,
  );
  await assertCellAdmission(tx, environment, now);
  if ((await currentEpoch(tx, allocation.environmentId)) !== epoch)
    throw denied("The retained allocation has a stale activation epoch");
  if ((await admissionControlFor(tx)).state === "paused") throw denied("New admission is paused");
}

async function obtainIntent(
  state: InfrastructureState,
  actor: Actor,
  id: string,
  input: CellLifecycleRequestInput,
  key: string,
) {
  return write(state.store, async (tx) => {
    assertInfrastructureFresh(state, actor);
    const row = await allocationFor(tx, id);
    const request = await requestFor(tx, actor, key, releaseActor, { id, input });
    if (request.existing) {
      const [previous] = await tx
        .select()
        .from(schema.infrastructureSteps)
        .where(eq(schema.infrastructureSteps.id, request.existing.resourceId));
      if (previous?.state === "refused") throw dataRetained();
      if (previous?.state === "unknown")
        throw denied("The provider outcome is uncertain; the cell reservation is retained");
      return null;
    }
    if (!row.runId || row.cleanupState === "pending" || row.state === "released")
      throw denied("The allocation has work in progress or has already been released");
    const preparation = await preparationFor(tx, row.preparationId);
    const manifest = preparationManifest(preparation);
    const binding = manifest.providerBinding;
    const provider = state.provider;
    if (
      !provider ||
      (input.action !== "stop" && !provider.qualified) ||
      binding?.targetId !== provider.targetId ||
      binding.providerId !== provider.id ||
      binding.version !== provider.version ||
      (input.action === "release" && !provider.release)
    )
      throw new DomainError(
        "CAPABILITY_UNAVAILABLE",
        "The exact cell provider is unavailable",
        503,
      );
    if (input.expectedHash !== preparation.hash) throw denied("The manifest hash has changed");
    if (
      input.action === "stop"
        ? row.state !== "verified"
        : row.state !== "quarantined" || row.cleanupState !== "stopped"
    )
      throw denied("The allocation is outside the required lifecycle state");
    const resources = await resourcesFor(tx, row.id);
    const sandbox = resources.sandbox;
    if (
      !sandbox ||
      !resources.network ||
      !resources.data ||
      sandbox.scope.allocationId !== row.id ||
      sandbox.scope.manifestHash !== preparation.hash
    )
      throw denied("The allocation lacks complete, exact provider receipts");
    if (input.action === "resume") await requireResume(state, tx, actor, row, sandbox.scope.epoch);
    const attempt = randomUUID();
    await tx.insert(schema.infrastructureSteps).values({
      id: attempt,
      allocationId: row.id,
      runId: row.runId,
      kind: `owner-${input.action}:${attempt}`,
      state: "intended",
      scope: { ...sandbox.scope },
      configurationHash: preparation.hash,
      providerId: sandbox.id,
      createdAt: state.now(),
    });
    await tx
      .update(schema.infrastructureAllocations)
      .set({ state: "quarantined", cleanupState: "pending", updatedAt: state.now() })
      .where(eq(schema.infrastructureAllocations.id, row.id));
    await recordRequest(
      tx,
      foundationState(state.store, { now: state.now }),
      key,
      request.digest,
      attempt,
      releaseActor,
      false,
    );
    await appendAudit(
      tx,
      actor,
      row.projectId,
      `infrastructure.cell.${input.action}.intended`,
      `Cell ${row.id}`,
    );
    return { row, attempt, manifest, resources, sandbox, provider };
  });
}
type Intent = NonNullable<Awaited<ReturnType<typeof obtainIntent>>>;

async function profile(intent: Intent, running: boolean) {
  const { manifest, sandbox, resources, provider } = intent;
  const inspection = await provider.inspect(sandbox.scope, manifest, resources);
  assertInspection(inspection, manifest, sandbox.scope, running);
  for (const kind of ["network", "data", "sandbox"] as const)
    if (resources[kind]?.id !== inspection[kind]?.id)
      throw denied("The provider resource identity changed");
  return inspection;
}

async function perform(state: InfrastructureState, actor: Actor, action: Action, intent: Intent) {
  const { provider, sandbox, row, manifest, resources } = intent;
  if (action === "stop") {
    const result = await provider.quarantine(sandbox.scope, sandbox);
    if (!result.stopped || !result.evidence?.trim())
      throw denied("The exact sandbox stop was not confirmed");
    return result.evidence;
  }
  await profile(intent, false);
  if (action === "release") {
    await provider.release?.(sandbox.scope, manifest);
    const after = await provider.inspect(sandbox.scope, manifest, resources);
    if (after.running || after.network || after.data || after.sandbox || !after.evidence?.trim())
      throw denied("The provider has not confirmed absence of all cell resources");
    return after.evidence;
  }
  await write(state.store, (tx) => requireResume(state, tx, actor, row, sandbox.scope.epoch));
  await provider.start(sandbox.scope, sandbox);
  return (await profile(intent, true)).evidence;
}

export async function transitionCell(
  state: InfrastructureState,
  actor: Actor,
  id: string,
  input: CellLifecycleRequestInput,
  key: string,
) {
  assertInfrastructureFresh(state, actor);
  const intent = await obtainIntent(state, actor, id, input, key);
  if (!intent) return allocationView(await allocationFor(state.store.db, id));
  const { row, sandbox, attempt, provider } = intent;
  let evidence: string;
  try {
    evidence = await perform(state, actor, input.action, intent);
    if (evidence.length > 256) throw denied("Provider evidence is oversized");
    return await write(state.store, async (tx) => {
      if (input.action === "resume")
        await requireResume(state, tx, actor, row, sandbox.scope.epoch);
      await tx
        .update(schema.infrastructureSteps)
        .set({ state: "received", evidence })
        .where(eq(schema.infrastructureSteps.id, attempt));
      await tx
        .update(schema.infrastructureAllocations)
        .set({
          state:
            input.action === "resume"
              ? "verified"
              : input.action === "release"
                ? "released"
                : "quarantined",
          cleanupState: input.action === "resume" ? "not_required" : "stopped",
          reason: input.action === "stop" ? "OWNER_STOPPED" : null,
          updatedAt: state.now(),
        })
        .where(eq(schema.infrastructureAllocations.id, id));
      await tx
        .update(schema.foundationRequests)
        .set({ terminalAt: state.now() })
        .where(eq(schema.foundationRequests.key, key));
      await appendAudit(
        tx,
        actor,
        row.projectId,
        `infrastructure.cell.${input.action}.confirmed`,
        `Cell ${id}`,
      );
      return allocationView(await allocationFor(tx, id));
    });
  } catch (error) {
    const refused =
      input.action === "release" &&
      error instanceof DomainError &&
      error.code === "CELL_DATA_RETAINED";
    if (input.action === "resume")
      await provider.quarantine(sandbox.scope, sandbox).catch(() => undefined);
    await write(state.store, async (tx) => {
      await tx
        .update(schema.infrastructureSteps)
        .set({ state: refused ? "refused" : "unknown" })
        .where(eq(schema.infrastructureSteps.id, attempt));
      await tx
        .update(schema.infrastructureAllocations)
        .set(
          refused
            ? {
                state: row.state,
                cleanupState: row.cleanupState,
                reason: row.reason,
                updatedAt: state.now(),
              }
            : { reason: "LIFECYCLE_OUTCOME_UNCERTAIN", updatedAt: state.now() },
        )
        .where(eq(schema.infrastructureAllocations.id, id));
      if (refused)
        await tx
          .update(schema.foundationRequests)
          .set({ terminalAt: state.now() })
          .where(eq(schema.foundationRequests.key, key));
      await appendAudit(
        tx,
        actor,
        row.projectId,
        `infrastructure.cell.${input.action}.${refused ? "refused" : "uncertain"}`,
        `Cell ${id}`,
      );
    });
    if (refused) throw dataRetained();
    throw denied("The provider outcome is uncertain; the cell reservation is retained");
  }
}
