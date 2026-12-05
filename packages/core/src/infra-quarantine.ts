import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, asc, eq, isNotNull, lte, ne, or } from "drizzle-orm";
import { contextFor } from "./foundation-queue.js";
import { immutableSnapshot } from "./infra-policy.js";
import type { ProviderScope } from "./infra-provider.js";
import { type InfrastructureState, preparationFor, preparationManifest } from "./infra-state.js";
import { allocationFor, executionActor, markAllocation, resourcesFor } from "./infra-steps.js";
import { appendAudit, write } from "./journal.js";

const STOP_RETRY_MS = 60_000;
const STOP_BATCH_SIZE = 16;

/** Revocation does not authorize new work; this narrow safety authority only stops an exact owned mapping. */
export async function protectiveQuarantine(
  state: InfrastructureState,
  input: ExecutionContext,
  lifecycle = false,
) {
  const context = immutableSnapshot(input),
    provider = state.provider;
  if (!provider) return;
  const actor = lifecycle
    ? { id: "infrastructure-lifecycle", kind: "service" as const, projectIds: [context.projectId] }
    : executionActor(context);
  const intention = await write(state.store, async (tx) => {
    const allocation = await allocationFor(tx, context);
    const now = state.now();
    const reason = lifecycle ? await lifecycleReason(tx, allocation, now) : null;
    if (lifecycle && !reason) return null;
    const preparation = await preparationFor(tx, allocation.preparationId);
    const binding = preparationManifest(preparation).providerBinding;
    if (binding?.providerId !== provider.id || binding.targetId !== provider.targetId) return null;
    const steps = await tx
      .select()
      .from(schema.infrastructureSteps)
      .where(eq(schema.infrastructureSteps.allocationId, allocation.id));
    const sandbox = steps.find((step) => step.kind === "sandbox"),
      started = steps.find((step) => step.kind === "start");
    if (!started || !sandbox?.providerId || !sandbox.evidence) return null;
    const resources = await resourcesFor(tx, allocation.id);
    if (!resources.sandbox) return null;
    const scope = immutableSnapshot(sandbox.scope as unknown as ProviderScope),
      resource = immutableSnapshot(resources.sandbox);
    const attemptId = randomUUID();
    await tx.insert(schema.infrastructureSteps).values({
      id: attemptId,
      allocationId: allocation.id,
      runId: context.runId,
      kind: `quarantine:${attemptId}`,
      state: "intended",
      scope: { ...scope },
      configurationHash: scope.manifestHash,
      providerId: resource.id,
      createdAt: now,
    });
    await tx
      .update(schema.infrastructureAllocations)
      .set({ cleanupState: "pending", updatedAt: now })
      .where(eq(schema.infrastructureAllocations.id, allocation.id));
    await appendAudit(
      tx,
      actor,
      context.projectId,
      "infrastructure.quarantine.intended",
      `Protective stop intent for exact mapped sandbox of allocation ${allocation.id}; data and reservations retained`,
    );
    return { scope, resource, attemptId, reason };
  });
  if (!intention) return;
  let stopped = false,
    evidence = "PROTECTIVE_STOP_UNCERTAIN";
  try {
    const result = immutableSnapshot(
      await provider.quarantine(intention.scope, intention.resource),
    );
    stopped = result.stopped && Boolean(result.evidence?.trim()) && result.evidence.length <= 256;
    if (stopped) evidence = result.evidence;
  } catch {
    /* A safety stop failure is recorded durably below; capacity is never released. */
  }
  await write(state.store, async (tx) => {
    await tx
      .update(schema.infrastructureSteps)
      .set({ state: stopped ? "stopped" : "unknown", evidence })
      .where(
        and(
          eq(schema.infrastructureSteps.allocationId, intention.scope.allocationId),
          eq(schema.infrastructureSteps.id, intention.attemptId),
        ),
      );
    const steps = await tx
      .select()
      .from(schema.infrastructureSteps)
      .where(eq(schema.infrastructureSteps.allocationId, intention.scope.allocationId));
    const pendingStart = steps.some((step) => step.kind === "start" && step.state === "intended");
    await tx
      .update(schema.infrastructureAllocations)
      .set({
        cleanupState: stopped && !pendingStart ? "stopped" : "pending",
        ...(intention.reason && stopped && !pendingStart
          ? { state: "quarantined", reason: intention.reason }
          : {}),
        updatedAt: state.now(),
      })
      .where(
        and(
          eq(schema.infrastructureAllocations.id, intention.scope.allocationId),
          intention.reason
            ? ne(schema.infrastructureAllocations.cleanupState, "stopped")
            : undefined,
        ),
      );
    await appendAudit(
      tx,
      actor,
      context.projectId,
      "infrastructure.quarantine.outcome",
      `Protective stop ${stopped ? "confirmed" : "uncertain"}; persistent data and resource reservations retained`,
    );
  });
}

type Allocation = typeof schema.infrastructureAllocations.$inferSelect;

async function lifecycleReason(tx: DatabaseAccess, allocation: Allocation, now: Date) {
  if (
    allocation.state !== "verified" ||
    allocation.cleanupState === "stopped" ||
    (allocation.cleanupState === "pending" &&
      allocation.updatedAt.getTime() > now.getTime() - STOP_RETRY_MS)
  )
    return null;
  const [scope] = await tx
    .select({ project: schema.projects.status, expiresAt: schema.environments.expiresAt })
    .from(schema.environments)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.environments.projectId))
    .where(
      and(
        eq(schema.environments.id, allocation.environmentId),
        eq(schema.projects.id, allocation.projectId),
      ),
    );
  if (scope?.project === "suspended") return "PROJECT_SUSPENDED";
  return scope?.expiresAt && scope.expiresAt <= now ? "ENVIRONMENT_EXPIRED" : null;
}

/** Stops previously verified cells only. In-flight provisioning retains its own fencing and cleanup. */
export async function stopInactiveInfrastructure(state: InfrastructureState) {
  if (!state.provider) return;
  const now = state.now();
  const allocations = await state.store.db
    .select({ runId: schema.infrastructureAllocations.runId })
    .from(schema.infrastructureAllocations)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.infrastructureAllocations.projectId))
    .innerJoin(
      schema.environments,
      and(
        eq(schema.environments.id, schema.infrastructureAllocations.environmentId),
        eq(schema.environments.projectId, schema.infrastructureAllocations.projectId),
      ),
    )
    .where(
      and(
        eq(schema.infrastructureAllocations.state, "verified"),
        isNotNull(schema.infrastructureAllocations.runId),
        ne(schema.infrastructureAllocations.cleanupState, "stopped"),
        or(
          eq(schema.infrastructureAllocations.cleanupState, "not_required"),
          lte(schema.infrastructureAllocations.updatedAt, new Date(now.getTime() - STOP_RETRY_MS)),
        ),
        or(eq(schema.projects.status, "suspended"), lte(schema.environments.expiresAt, now)),
      ),
    )
    .orderBy(
      asc(schema.infrastructureAllocations.updatedAt),
      asc(schema.infrastructureAllocations.id),
    )
    .limit(STOP_BATCH_SIZE);
  for (const { runId } of allocations)
    if (runId) await protectiveQuarantine(state, await contextFor(state.store.db, runId), true);
}
export async function fenceInfrastructure(state: InfrastructureState, input: ExecutionContext) {
  const context = immutableSnapshot(input);
  await protectiveQuarantine(state, context);
  await markAllocation(state, context, "unknown", "SETTLEMENT_FENCED");
}
