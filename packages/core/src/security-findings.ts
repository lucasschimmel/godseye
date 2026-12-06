import { randomUUID } from "node:crypto";
import { SECURITY_LIMITS } from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import {
  type AdvisoryRow,
  type AssetRow,
  combineSignals,
  type FindingRow,
  loadAdvisories,
  OPEN_STATUSES,
  type SignalRow,
  signalsFor,
  uniqueCves,
} from "./security-data.js";
import type { OsvAffected } from "./security-ports.js";
import { computePriority } from "./security-priority.js";
import { evaluateAffected, packageKey } from "./security-ranges.js";

type IndexedAdvisory = Omit<AdvisoryRow, "affected"> & { affected: OsvAffected[] };
/** Stored advisories keyed by normalized `(ecosystem, package)`. */
export type AdvisoryIndex = Map<string, IndexedAdvisory[]>;

export interface Evaluation {
  opened: string[];
  fixed: string[];
  reopened: string[];
  /** CVEs of findings opened or reopened in this evaluation (for the dossier archive). */
  cves: string[];
}

export function emptyEvaluation(): Evaluation {
  return { opened: [], fixed: [], reopened: [], cves: [] };
}

export function mergeEvaluation(target: Evaluation, next: Evaluation): Evaluation {
  target.opened.push(...next.opened);
  target.fixed.push(...next.fixed);
  target.reopened.push(...next.reopened);
  target.cves = [...new Set([...target.cves, ...next.cves])];
  return target;
}

export async function advisoryIndex(db: DatabaseAccess): Promise<AdvisoryIndex> {
  const index: AdvisoryIndex = new Map();
  for (const advisory of await loadAdvisories(db)) {
    const keys = new Set<string>();
    for (const entry of advisory.affected) {
      if (entry?.package?.ecosystem && entry.package.name)
        keys.add(packageKey(entry.package.ecosystem, entry.package.name));
    }
    for (const key of keys) index.set(key, [...(index.get(key) ?? []), advisory]);
  }
  return index;
}

interface Match {
  component: typeof schema.securityComponents.$inferSelect;
  advisory: IndexedAdvisory;
  fixedIn: string | null;
  /** True when no local comparator could confirm the version range (see security-ranges). */
  unverified: boolean;
}

const matchKey = (ecosystem: string, name: string, version: string, advisoryId: string) =>
  `${ecosystem}\u0000${name}\u0000${version}\u0000${advisoryId}`;

async function matchesFor(db: DatabaseAccess, asset: AssetRow, index: AdvisoryIndex) {
  const matches = new Map<string, Match>();
  if (!asset.currentSnapshotId) return matches;
  const components = await db
    .select()
    .from(schema.securityComponents)
    .where(eq(schema.securityComponents.snapshotId, asset.currentSnapshotId));
  for (const component of components) {
    for (const advisory of index.get(packageKey(component.ecosystem, component.name)) ?? []) {
      const verdict = evaluateAffected(
        component.ecosystem,
        component.name,
        component.version,
        advisory.affected,
      );
      if (!verdict.affected) continue;
      const key = matchKey(component.ecosystem, component.name, component.version, advisory.id);
      matches.set(key, {
        component,
        advisory,
        fixedIn: verdict.fixedIn,
        unverified: !verdict.verified,
      });
    }
  }
  return matches;
}

function priorityFor(
  asset: AssetRow,
  scope: FindingRow["scope"],
  advisory: Pick<AdvisoryRow, "severity" | "cveIds">,
  fixedIn: string | null,
  signals: Map<string, SignalRow>,
  unverified: boolean,
) {
  const combined = combineSignals(advisory.cveIds, signals);
  return computePriority({
    severity: advisory.severity.level,
    kev: combined.kev,
    epssScore: combined.epss?.score ?? null,
    exposure: asset.exposure,
    scope,
    fixedIn,
    unverified,
  });
}

function withNote(note: string | null, line: string): string {
  if (note?.includes(line)) return note;
  return (note ? `${note}\n${line}` : line).slice(-SECURITY_LIMITS.noteBytes);
}

/** Updates one existing finding against a current match; returns its lifecycle change. */
async function refreshExisting(
  db: DatabaseAccess,
  row: FindingRow,
  match: Match,
  computed: ReturnType<typeof computePriority>,
  now: Date,
): Promise<"reopened" | "none"> {
  const f = schema.securityFindings;
  if (row.status === "false_positive") return "none";
  if (match.advisory.withdrawnAt) {
    await db
      .update(f)
      .set({
        status: "false_positive",
        waiverUntil: null,
        resolvedAt: now,
        note: withNote(row.note, "advisory withdrawn"),
        revision: row.revision + 1,
      })
      .where(eq(f.id, row.id));
    return "none";
  }
  const base = {
    lastSeenAt: now,
    priority: computed.priority,
    reasons: computed.reasons,
    fixedIn: match.fixedIn,
    scope: match.component.scope,
  };
  const expired = row.status === "waived" && (row.waiverUntil?.getTime() ?? 0) <= now.getTime();
  if (expired || row.status === "fixed") {
    await db
      .update(f)
      .set({
        ...base,
        status: "new",
        waiverUntil: null,
        resolvedAt: null,
        revision: row.revision + 1,
      })
      .where(eq(f.id, row.id));
    return "reopened";
  }
  await db.update(f).set(base).where(eq(f.id, row.id));
  return "none";
}

/**
 * Recomputes the findings of one asset from its current snapshot and the stored advisories, with
 * no network access: new matches open, vanished matches close as fixed, expired waivers reopen,
 * withdrawn advisories become false positives, false positives are never touched.
 */
export async function evaluateAsset(
  db: DatabaseAccess,
  asset: AssetRow,
  index: AdvisoryIndex,
  now: Date,
): Promise<Evaluation> {
  const result = emptyEvaluation();
  const f = schema.securityFindings;
  const matches = await matchesFor(db, asset, index);
  const existing = await db.select().from(f).where(eq(f.assetId, asset.id));
  const byKey = new Map(
    existing.map((row) => [
      matchKey(row.ecosystem, row.component, row.version, row.advisoryId),
      row,
    ]),
  );
  const signals = await signalsFor(
    db,
    [...matches.values()].flatMap((match) => match.advisory.cveIds),
  );
  for (const [key, match] of matches) {
    const computed = priorityFor(
      asset,
      match.component.scope,
      match.advisory,
      match.fixedIn,
      signals,
      match.unverified,
    );
    const row = byKey.get(key);
    if (row) {
      if ((await refreshExisting(db, row, match, computed, now)) === "reopened") {
        result.reopened.push(row.id);
        result.cves.push(...uniqueCves(match.advisory.cveIds));
      }
      continue;
    }
    if (match.advisory.withdrawnAt) continue;
    const id = randomUUID();
    await db.insert(f).values({
      id,
      assetId: asset.id,
      ecosystem: match.component.ecosystem,
      component: match.component.name,
      version: match.component.version,
      scope: match.component.scope,
      advisoryId: match.advisory.id,
      priority: computed.priority,
      reasons: computed.reasons,
      fixedIn: match.fixedIn,
      status: "new",
      firstSeenAt: now,
      lastSeenAt: now,
      revision: 1,
    });
    result.opened.push(id);
    result.cves.push(...uniqueCves(match.advisory.cveIds));
  }
  for (const [key, row] of byKey) {
    if (matches.has(key) || !(OPEN_STATUSES.includes(row.status) || row.status === "waived"))
      continue;
    await db
      .update(f)
      .set({ status: "fixed", waiverUntil: null, resolvedAt: now, revision: row.revision + 1 })
      .where(eq(f.id, row.id));
    result.fixed.push(row.id);
  }
  result.cves = [...new Set(result.cves)];
  return result;
}

/** Re-evaluates every asset that has a current snapshot. */
export async function evaluateAll(db: DatabaseAccess, now: Date): Promise<Evaluation> {
  const index = await advisoryIndex(db);
  const assets = await db
    .select()
    .from(schema.securityAssets)
    .where(isNotNull(schema.securityAssets.currentSnapshotId));
  const total = emptyEvaluation();
  for (const asset of assets) mergeEvaluation(total, await evaluateAsset(db, asset, index, now));
  return total;
}

/** Recomputes priority and reasons of open and waived findings after signals changed. */
export async function recomputePriorities(db: DatabaseAccess): Promise<number> {
  const f = schema.securityFindings;
  const rows = await db
    .select({ finding: f, asset: schema.securityAssets, advisory: schema.securityAdvisories })
    .from(f)
    .innerJoin(schema.securityAssets, eq(schema.securityAssets.id, f.assetId))
    .innerJoin(schema.securityAdvisories, eq(schema.securityAdvisories.id, f.advisoryId))
    .where(inArray(f.status, [...OPEN_STATUSES, "waived"]));
  const signals = await signalsFor(
    db,
    rows.flatMap((row) => row.advisory.cveIds),
  );
  let changed = 0;
  for (const { finding, asset, advisory } of rows) {
    // Ranges are not re-evaluated here, so the stored verification state carries over.
    const unverified = finding.reasons.includes("range-unverified");
    const computed = priorityFor(
      asset,
      finding.scope,
      advisory,
      finding.fixedIn,
      signals,
      unverified,
    );
    if (
      computed.priority === finding.priority &&
      computed.reasons.join(",") === finding.reasons.join(",")
    )
      continue;
    await db
      .update(f)
      .set({ priority: computed.priority, reasons: computed.reasons })
      .where(and(eq(f.id, finding.id)));
    changed++;
  }
  return changed;
}
