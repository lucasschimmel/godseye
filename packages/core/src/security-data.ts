import type {
  ExploitSignalsView,
  FindingStatus,
  SecurityAssetView,
  SecurityFindingView,
} from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, asc, count, desc, eq, inArray, type SQL } from "drizzle-orm";
import type { OsvAffected } from "./security-ports.js";

export type AssetRow = typeof schema.securityAssets.$inferSelect;
export type FindingRow = typeof schema.securityFindings.$inferSelect;
export type AdvisoryRow = typeof schema.securityAdvisories.$inferSelect;
export type SignalRow = typeof schema.securitySignals.$inferSelect;

export const OPEN_STATUSES: readonly FindingStatus[] = ["new", "triaged", "fix_proposed"];
export const CVE_PATTERN = /^CVE-\d{4}-\d{4,7}$/;
const iso = (value: Date) => value.toISOString();

export function uniqueCves(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => CVE_PATTERN.test(value)))];
}

export async function signalsFor(
  db: DatabaseAccess,
  cveIds: readonly string[],
): Promise<Map<string, SignalRow>> {
  const unique = [...new Set(cveIds)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select()
    .from(schema.securitySignals)
    .where(inArray(schema.securitySignals.cveId, unique));
  return new Map(rows.map((row) => [row.cveId, row]));
}

/** Strongest exploitation signals over a set of CVEs: any KEV entry, highest EPSS score. */
export function combineSignals(
  cveIds: readonly string[],
  signals: Map<string, SignalRow>,
): ExploitSignalsView {
  let kev: ExploitSignalsView["kev"] = null;
  let epss: ExploitSignalsView["epss"] = null;
  for (const cveId of cveIds) {
    const row = signals.get(cveId);
    if (!row) continue;
    if (row.kev && !kev) kev = row.kev;
    if (row.epssScore !== null && (!epss || row.epssScore > epss.score))
      epss = {
        score: row.epssScore,
        percentile: row.epssPercentile ?? 0,
        date: row.epssDate ?? "",
      };
  }
  return { kev, epss };
}

/** Advisories with their `affected` entries indexed for the matcher. */
export async function loadAdvisories(db: DatabaseAccess, ids?: readonly string[]) {
  if (ids && ids.length === 0) return [];
  const query = db.select().from(schema.securityAdvisories);
  const rows = ids
    ? await query.where(inArray(schema.securityAdvisories.id, [...ids]))
    : await query;
  return rows.map((row) => ({ ...row, affected: (row.affected ?? []) as OsvAffected[] }));
}

type FindingJoin = { finding: FindingRow; asset: AssetRow; advisory: AdvisoryRow };

export async function findingViews(
  db: DatabaseAccess,
  rows: readonly FindingJoin[],
): Promise<SecurityFindingView[]> {
  const signals = await signalsFor(
    db,
    rows.flatMap((row) => row.advisory.cveIds),
  );
  return rows.map(({ finding, asset, advisory }) => ({
    id: finding.id,
    asset: {
      id: asset.id,
      key: asset.key,
      label: asset.label,
      kind: asset.kind,
      projectId: asset.projectId,
      exposure: asset.exposure,
    },
    component: {
      ecosystem: finding.ecosystem,
      name: finding.component,
      version: finding.version,
      scope: finding.scope,
    },
    advisoryId: finding.advisoryId,
    cveIds: uniqueCves(advisory.cveIds),
    summary: advisory.summary || advisory.id,
    severity: advisory.severity,
    signals: combineSignals(advisory.cveIds, signals),
    priority: finding.priority,
    reasons: finding.reasons as SecurityFindingView["reasons"],
    fixedIn: finding.fixedIn,
    status: finding.status,
    waiverUntil: finding.waiverUntil ? iso(finding.waiverUntil) : null,
    note: finding.note,
    firstSeenAt: iso(finding.firstSeenAt),
    lastSeenAt: iso(finding.lastSeenAt),
    resolvedAt: finding.resolvedAt ? iso(finding.resolvedAt) : null,
    revision: finding.revision,
  }));
}

/** Findings joined with their asset and advisory, filtered and ordered by the caller. */
export function selectFindings(
  db: DatabaseAccess,
  where: SQL | undefined,
  order: "recent" | "priority",
  limit: number,
) {
  const f = schema.securityFindings;
  const ordering =
    order === "recent"
      ? [desc(f.lastSeenAt), desc(f.id)]
      : [asc(f.priority), desc(f.lastSeenAt), desc(f.id)];
  return db
    .select({ finding: f, asset: schema.securityAssets, advisory: schema.securityAdvisories })
    .from(f)
    .innerJoin(schema.securityAssets, eq(schema.securityAssets.id, f.assetId))
    .innerJoin(schema.securityAdvisories, eq(schema.securityAdvisories.id, f.advisoryId))
    .where(where)
    .orderBy(...ordering)
    .limit(limit);
}

export async function findingView(db: DatabaseAccess, id: string) {
  const rows = await selectFindings(db, eq(schema.securityFindings.id, id), "recent", 1);
  return (await findingViews(db, rows))[0] ?? null;
}

export async function assetView(db: DatabaseAccess, asset: AssetRow): Promise<SecurityAssetView> {
  const [snapshot] = asset.currentSnapshotId
    ? await db
        .select()
        .from(schema.securitySnapshots)
        .where(eq(schema.securitySnapshots.id, asset.currentSnapshotId))
    : [];
  const [open] = await db
    .select({ value: count() })
    .from(schema.securityFindings)
    .where(
      and(
        eq(schema.securityFindings.assetId, asset.id),
        inArray(schema.securityFindings.status, [...OPEN_STATUSES]),
      ),
    );
  return {
    id: asset.id,
    key: asset.key,
    kind: asset.kind,
    label: asset.label,
    projectId: asset.projectId,
    environmentId: asset.environmentId,
    exposure: asset.exposure,
    snapshot: snapshot
      ? {
          id: snapshot.id,
          source: snapshot.source,
          reference: snapshot.reference,
          components: snapshot.components,
          collectedAt: iso(snapshot.collectedAt),
        }
      : null,
    openFindings: Number(open?.value ?? 0),
  };
}

/** Byte-bounded UTF-8 truncation that never splits a character. */
export function truncateBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const cut = Buffer.from(text, "utf8")
    .subarray(0, maxBytes - 3)
    .toString("utf8")
    .replace(/�+$/, "");
  return `${cut}...`;
}
