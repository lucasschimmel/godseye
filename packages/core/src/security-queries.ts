import {
  DossierQuery,
  FINDING_PRIORITIES,
  FINDING_STATUSES,
  type FindingPriority,
  FindingQuery,
  type FindingStatus,
  SECURITY_FEEDS,
  SECURITY_LIMITS,
  type SecurityOverviewView,
} from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { z } from "zod";
import { DomainError } from "./errors.js";
import {
  assetView,
  combineSignals,
  findingViews,
  OPEN_STATUSES,
  selectFindings,
  signalsFor,
} from "./security-data.js";
import { bulletinView, openFindingCount } from "./security-dossier-data.js";

const iso = (value: Date) => value.toISOString();

export function encodeCursor(moment: Date, id: string): string {
  return Buffer.from(JSON.stringify([iso(moment), id]), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { at: Date; id: string } {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(value) && typeof value[0] === "string" && typeof value[1] === "string") {
      const at = new Date(value[0]);
      if (!Number.isNaN(at.getTime()) && value[1].length <= 80) return { at, id: value[1] };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new DomainError("INVALID_CURSOR", "The page cursor is invalid", 400);
}

async function feedStates(db: DatabaseAccess) {
  const rows = await db.select().from(schema.securityFeedState);
  return SECURITY_FEEDS.map((feed) => {
    const row = rows.find((candidate) => candidate.feed === feed);
    return {
      feed,
      lastAttemptAt: row?.lastAttemptAt ? iso(row.lastAttemptAt) : null,
      lastSuccessAt: row?.lastSuccessAt ? iso(row.lastSuccessAt) : null,
      lastError: row?.lastError ?? null,
      items: row?.items ?? 0,
    };
  });
}

export async function overview(db: DatabaseAccess): Promise<SecurityOverviewView> {
  const f = schema.securityFindings;
  const grouped = await db
    .select({ status: f.status, priority: f.priority, value: count() })
    .from(f)
    .groupBy(f.status, f.priority);
  const open = Object.fromEntries(FINDING_PRIORITIES.map((p) => [p, 0])) as Record<
    FindingPriority,
    number
  >;
  const byStatus = Object.fromEntries(FINDING_STATUSES.map((s) => [s, 0])) as Record<
    FindingStatus,
    number
  >;
  for (const row of grouped) {
    byStatus[row.status] += Number(row.value);
    if (OPEN_STATUSES.includes(row.status)) open[row.priority] += Number(row.value);
  }
  const assets = await db
    .select()
    .from(schema.securityAssets)
    .orderBy(asc(schema.securityAssets.label), asc(schema.securityAssets.id))
    .limit(SECURITY_LIMITS.assets);
  const recentRows = await db
    .select({ finding: f, asset: schema.securityAssets, advisory: schema.securityAdvisories })
    .from(f)
    .innerJoin(schema.securityAssets, eq(schema.securityAssets.id, f.assetId))
    .innerJoin(schema.securityAdvisories, eq(schema.securityAdvisories.id, f.advisoryId))
    .orderBy(desc(f.firstSeenAt), desc(f.id))
    .limit(20);
  const bulletins = await db
    .select()
    .from(schema.securityBulletins)
    .orderBy(desc(schema.securityBulletins.publishedAt), asc(schema.securityBulletins.id))
    .limit(10);
  const [dossiers] = await db.select({ value: count() }).from(schema.securityDossiers);
  return {
    open,
    byStatus,
    assets: await Promise.all(assets.map((asset) => assetView(db, asset))),
    feeds: await feedStates(db),
    recent: await findingViews(db, recentRows),
    bulletins: bulletins.map(bulletinView),
    dossiers: Number(dossiers?.value ?? 0),
  };
}

export async function findingsPage(db: DatabaseAccess, query: z.infer<typeof FindingQuery>) {
  const data = FindingQuery.parse(query);
  const f = schema.securityFindings;
  const filters: (SQL | undefined)[] = [
    data.priority ? eq(f.priority, data.priority) : undefined,
    data.status ? eq(f.status, data.status) : undefined,
    data.open === "true" ? inArray(f.status, [...OPEN_STATUSES]) : undefined,
    data.open === "false" ? notInArray(f.status, [...OPEN_STATUSES]) : undefined,
    data.projectId ? eq(schema.securityAssets.projectId, data.projectId) : undefined,
    data.assetId ? eq(f.assetId, data.assetId) : undefined,
    data.cveId
      ? sql`${schema.securityAdvisories.cveIds} @> ${JSON.stringify([data.cveId])}::jsonb`
      : undefined,
  ];
  if (data.cursor) {
    const cursor = decodeCursor(data.cursor);
    filters.push(
      or(lt(f.lastSeenAt, cursor.at), and(eq(f.lastSeenAt, cursor.at), lt(f.id, cursor.id))),
    );
  }
  const rows = await selectFindings(db, and(...filters), "recent", SECURITY_LIMITS.pageSize + 1);
  const page = rows.slice(0, SECURITY_LIMITS.pageSize);
  const last = page[page.length - 1];
  return {
    findings: await findingViews(db, page),
    nextCursor:
      rows.length > SECURITY_LIMITS.pageSize && last
        ? encodeCursor(last.finding.lastSeenAt, last.finding.id)
        : null,
  };
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (match) => `\\${match}`);

export async function dossiersPage(db: DatabaseAccess, query: z.infer<typeof DossierQuery>) {
  const data = DossierQuery.parse(query);
  const d = schema.securityDossiers;
  const filters: (SQL | undefined)[] = [
    data.q
      ? or(ilike(d.cveId, `%${escapeLike(data.q)}%`), ilike(d.title, `%${escapeLike(data.q)}%`))
      : undefined,
    data.affectsUs ? eq(d.affectsUs, data.affectsUs) : undefined,
  ];
  if (data.cursor) {
    const cursor = decodeCursor(data.cursor);
    filters.push(
      or(lt(d.updatedAt, cursor.at), and(eq(d.updatedAt, cursor.at), lt(d.cveId, cursor.id))),
    );
  }
  const rows = await db
    .select()
    .from(d)
    .where(and(...filters))
    .orderBy(desc(d.updatedAt), desc(d.cveId))
    .limit(SECURITY_LIMITS.pageSize + 1);
  const page = rows.slice(0, SECURITY_LIMITS.pageSize);
  const signals = await signalsFor(
    db,
    page.map((row) => row.cveId),
  );
  const b = schema.securityBulletins;
  const dossiers = await Promise.all(
    page.map(async (row) => {
      const [bulletins] = await db
        .select({ value: count() })
        .from(b)
        .where(sql`${b.cveIds} @> ${JSON.stringify([row.cveId])}::jsonb`);
      return {
        cveId: row.cveId,
        title: row.title,
        severity: row.severity,
        affectsUs: row.affectsUs,
        openFindings: (await openFindingCount(db, row.advisoryIds)).open,
        updatedAt: iso(row.updatedAt),
        kev: combineSignals([row.cveId], signals).kev !== null,
        bulletins: Number(bulletins?.value ?? 0),
      };
    }),
  );
  const last = page[page.length - 1];
  return {
    dossiers,
    nextCursor:
      rows.length > SECURITY_LIMITS.pageSize && last
        ? encodeCursor(last.updatedAt, last.cveId)
        : null,
  };
}
