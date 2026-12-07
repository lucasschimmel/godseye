import { createHash, randomUUID } from "node:crypto";
import { SECURITY_LIMITS, SubmitInventory, type SubmitInventoryInput } from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, count, desc, eq, inArray, not } from "drizzle-orm";
import { DomainError, parseInput } from "./errors.js";
import { finalizeComponents, type ParsedComponent } from "./inventory/common.js";
import type { AssetRow } from "./security-data.js";
import { advisoryIndex, type Evaluation, evaluateAsset } from "./security-findings.js";

type Submission = ReturnType<typeof SubmitInventory.parse>;

/** SHA-256 over the sorted, deduplicated component list: identical inventories share a digest. */
export function inventoryDigest(components: readonly ParsedComponent[]): string {
  const hash = createHash("sha256");
  for (const c of components)
    hash.update(`${c.ecosystem}\t${c.name}\t${c.version}\t${c.scope}\t${String(c.direct)}\n`);
  return hash.digest("hex");
}

async function upsertAsset(db: DatabaseAccess, data: Submission, now: Date): Promise<AssetRow> {
  const a = schema.securityAssets;
  const values = {
    kind: data.asset.kind,
    label: data.asset.label,
    projectId: data.asset.projectId,
    environmentId: data.asset.environmentId,
    exposure: data.asset.exposure,
    updatedAt: now,
  };
  if (data.asset.projectId) {
    const [project] = await db
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(eq(schema.projects.id, data.asset.projectId));
    if (!project) throw new DomainError("NOT_FOUND", "Project not found", 404);
  }
  const [existing] = await db.select().from(a).where(eq(a.key, data.asset.key));
  if (existing) {
    const [updated] = await db.update(a).set(values).where(eq(a.id, existing.id)).returning();
    return updated ?? existing;
  }
  const [total] = await db.select({ value: count() }).from(a);
  if (Number(total?.value ?? 0) >= SECURITY_LIMITS.assets)
    throw new DomainError(
      "SECURITY_ASSET_LIMIT",
      `At most ${SECURITY_LIMITS.assets} inventory assets are allowed`,
      409,
    );
  const row: AssetRow = {
    id: randomUUID(),
    key: data.asset.key,
    ...values,
    currentSnapshotId: null,
    createdAt: now,
  };
  await db.insert(a).values(row);
  return row;
}

async function insertSnapshot(
  db: DatabaseAccess,
  assetId: string,
  data: Submission,
  components: readonly ParsedComponent[],
  digest: string,
  now: Date,
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.securitySnapshots).values({
    id,
    assetId,
    source: data.source,
    reference: data.reference,
    digest,
    components: components.length,
    collectedAt: now,
  });
  for (let start = 0; start < components.length; start += 1000) {
    await db.insert(schema.securityComponents).values(
      components.slice(start, start + 1000).map((component) => ({
        snapshotId: id,
        ...component,
      })),
    );
  }
  return id;
}

/** Keeps the newest snapshots of an asset; components cascade with their snapshot. */
async function pruneSnapshots(db: DatabaseAccess, assetId: string, current: string) {
  const s = schema.securitySnapshots;
  const keep = await db
    .select({ id: s.id })
    .from(s)
    .where(eq(s.assetId, assetId))
    .orderBy(desc(s.collectedAt), desc(s.id))
    .limit(SECURITY_LIMITS.snapshotsRetainedPerAsset);
  const ids = [...new Set([current, ...keep.map((row) => row.id)])];
  await db.delete(s).where(and(eq(s.assetId, assetId), not(inArray(s.id, ids))));
}

export interface SubmitResult {
  asset: AssetRow;
  changed: boolean;
  evaluation: Evaluation | null;
}

/**
 * Stores one inventory observation. An unchanged digest only touches the asset; a new one
 * becomes the current snapshot, old snapshots are pruned and the asset's findings are
 * re-evaluated against stored advisories (no network), so a fixed version closes at once.
 */
export async function submitInventory(
  db: DatabaseAccess,
  input: SubmitInventoryInput,
  now: Date,
): Promise<SubmitResult> {
  const data = parseInput(SubmitInventory, input);
  const components = finalizeComponents(data.components);
  const digest = inventoryDigest(components);
  const asset = await upsertAsset(db, data, now);
  if (asset.currentSnapshotId) {
    const [current] = await db
      .select()
      .from(schema.securitySnapshots)
      .where(eq(schema.securitySnapshots.id, asset.currentSnapshotId));
    if (current?.digest === digest) return { asset, changed: false, evaluation: null };
  }
  const snapshotId = await insertSnapshot(db, asset.id, data, components, digest, now);
  const [updated] = await db
    .update(schema.securityAssets)
    .set({ currentSnapshotId: snapshotId, updatedAt: now })
    .where(eq(schema.securityAssets.id, asset.id))
    .returning();
  const row = updated ?? { ...asset, currentSnapshotId: snapshotId };
  await pruneSnapshots(db, asset.id, snapshotId);
  const evaluation = await evaluateAsset(db, row, await advisoryIndex(db), now);
  return { asset: row, changed: true, evaluation };
}
