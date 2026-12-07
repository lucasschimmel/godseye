import { randomUUID } from "node:crypto";
import { type CveDossierView, SECURITY_LIMITS } from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { and, asc, count, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { combineSignals, OPEN_STATUSES, signalsFor, truncateBytes } from "./security-data.js";

type EntryRow = typeof schema.securityDossierEntries.$inferSelect;
type BulletinRow = typeof schema.securityBulletins.$inferSelect;
const iso = (value: Date) => value.toISOString();

export function advisoriesForCve(db: DatabaseAccess, cveId: string) {
  const a = schema.securityAdvisories;
  return db
    .select()
    .from(a)
    .where(or(eq(a.id, cveId), sql`${a.cveIds} @> ${JSON.stringify([cveId])}::jsonb`))
    .orderBy(asc(a.id));
}

export function bulletinsForCve(db: DatabaseAccess, cveId: string) {
  const b = schema.securityBulletins;
  return db
    .select()
    .from(b)
    .where(sql`${b.cveIds} @> ${JSON.stringify([cveId])}::jsonb`)
    .orderBy(desc(b.publishedAt), asc(b.id))
    .limit(200);
}

export function bulletinView(row: BulletinRow) {
  return {
    id: row.id,
    source: row.source,
    kind: row.kind,
    title: row.title,
    url: row.url,
    publishedAt: iso(row.publishedAt),
    cveIds: row.cveIds,
  };
}

/** Findings (any status) whose advisory names the CVE, with their asset. */
export async function findingsForCve(db: DatabaseAccess, advisoryIds: readonly string[]) {
  if (advisoryIds.length === 0) return [];
  const f = schema.securityFindings;
  return db
    .select({ finding: f, asset: schema.securityAssets })
    .from(f)
    .innerJoin(schema.securityAssets, eq(schema.securityAssets.id, f.assetId))
    .where(inArray(f.advisoryId, [...advisoryIds]))
    .orderBy(asc(schema.securityAssets.label), asc(f.component), asc(f.version))
    .limit(500);
}

export async function openFindingCount(db: DatabaseAccess, advisoryIds: readonly string[]) {
  if (advisoryIds.length === 0) return { open: 0, total: 0 };
  const f = schema.securityFindings;
  const [total] = await db
    .select({ value: count() })
    .from(f)
    .where(inArray(f.advisoryId, [...advisoryIds]));
  const [open] = await db
    .select({ value: count() })
    .from(f)
    .where(and(inArray(f.advisoryId, [...advisoryIds]), inArray(f.status, [...OPEN_STATUSES])));
  return { open: Number(open?.value ?? 0), total: Number(total?.value ?? 0) };
}

export async function hasInventory(db: DatabaseAccess): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.securityAssets.id })
    .from(schema.securityAssets)
    .where(isNotNull(schema.securityAssets.currentSnapshotId))
    .limit(1);
  return Boolean(row);
}

export async function latestEntry(
  db: DatabaseAccess,
  cveId: string,
  kind: "source" | "analysis",
  source: string,
): Promise<EntryRow | null> {
  const e = schema.securityDossierEntries;
  const [row] = await db
    .select()
    .from(e)
    .where(and(eq(e.cveId, cveId), eq(e.kind, kind), eq(e.source, source)))
    .orderBy(desc(e.createdAt), desc(e.id))
    .limit(1);
  return row ?? null;
}

/** Appends an entry unless the latest entry of the same source carries the same text. */
export async function appendEntry(
  db: DatabaseAccess,
  entry: Omit<EntryRow, "id" | "createdAt" | "model" | "agentTaskId"> &
    Partial<Pick<EntryRow, "model" | "agentTaskId">>,
  now: Date,
  onlyWhenChanged: boolean,
): Promise<boolean> {
  const bound =
    entry.kind === "source"
      ? SECURITY_LIMITS.dossierExcerptBytes
      : SECURITY_LIMITS.dossierAnalysisBytes;
  const text = truncateBytes(entry.text, bound);
  if (onlyWhenChanged) {
    const latest = await latestEntry(db, entry.cveId, entry.kind, entry.source);
    if (latest && latest.text === text && latest.url === entry.url) return false;
  }
  // History stays strictly ordered even when several entries land within one clock tick.
  const e = schema.securityDossierEntries;
  const [last] = await db
    .select({ at: e.createdAt })
    .from(e)
    .where(eq(e.cveId, entry.cveId))
    .orderBy(desc(e.createdAt))
    .limit(1);
  const createdAt =
    last && last.at.getTime() >= now.getTime() ? new Date(last.at.getTime() + 1) : now;
  await db.insert(e).values({
    id: randomUUID(),
    cveId: entry.cveId,
    kind: entry.kind,
    source: entry.source,
    url: entry.url,
    text,
    model: entry.model ?? null,
    agentTaskId: entry.agentTaskId ?? null,
    createdAt,
  });
  return true;
}

/** Full dossier view: append-only history in chronological order plus live counts. */
export async function dossierView(
  db: DatabaseAccess,
  cveId: string,
): Promise<CveDossierView | null> {
  const [row] = await db
    .select()
    .from(schema.securityDossiers)
    .where(eq(schema.securityDossiers.cveId, cveId));
  if (!row) return null;
  const e = schema.securityDossierEntries;
  const entries = await db
    .select()
    .from(e)
    .where(eq(e.cveId, cveId))
    .orderBy(asc(e.createdAt), asc(e.id));
  const counts = await openFindingCount(db, row.advisoryIds);
  const signals = await signalsFor(db, [cveId]);
  return {
    cveId: row.cveId,
    title: row.title,
    summary: row.summary,
    severity: row.severity,
    signals: combineSignals([cveId], signals),
    advisoryIds: row.advisoryIds,
    affectsUs: row.affectsUs,
    openFindings: counts.open,
    totalFindings: counts.total,
    sources: entries
      .filter((entry) => entry.kind === "source")
      .map((entry) => ({
        source: entry.source as CveDossierView["sources"][number]["source"],
        url: entry.url,
        fetchedAt: iso(entry.createdAt),
        excerpt: entry.text,
      })),
    bulletins: (await bulletinsForCve(db, cveId)).map(bulletinView),
    analyses: entries
      .filter((entry) => entry.kind === "analysis")
      .map((entry) => ({
        author: entry.source as CveDossierView["analyses"][number]["author"],
        text: entry.text,
        model: entry.model,
        agentTaskId: entry.agentTaskId,
        createdAt: iso(entry.createdAt),
      })),
    firstArchivedAt: iso(row.firstArchivedAt),
    updatedAt: iso(row.updatedAt),
    revision: row.revision,
  };
}
