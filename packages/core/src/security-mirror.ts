import { AdvisoryId, type SecurityFeed } from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { inArray, isNotNull, sql } from "drizzle-orm";
import { truncateBytes, uniqueCves } from "./security-data.js";
import {
  type EpssEntry,
  FeedError,
  type FetchedAdvisory,
  type FetchedBulletin,
  type KevEntry,
} from "./security-ports.js";
import { severityFromScore } from "./security-priority.js";

export const KEV_CATALOG_URL = "https://www.cisa.gov/known-exploited-vulnerabilities-catalog";
const CHUNK = 500;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size)
    out.push(items.slice(start, start + size));
  return out;
}

function dedupeBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...new Map(items.map((item) => [key(item), item])).values()];
}

function moment(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Normalizes one fetched advisory into a row; null when its id is not a valid OSV id. */
export function advisoryRow(advisory: FetchedAdvisory, now: Date) {
  if (!AdvisoryId.safeParse(advisory.id).success) return null;
  const score = advisory.severity.score;
  return {
    id: advisory.id,
    aliases: advisory.aliases.filter((alias) => typeof alias === "string").slice(0, 100),
    cveIds: uniqueCves([advisory.id, ...advisory.aliases]),
    summary: (advisory.summary ?? "").slice(0, 2000),
    details: (advisory.details ?? "").slice(0, 32_768),
    severity: {
      level: severityFromScore(score, advisory.severity.level ?? null),
      score: score !== null && Number.isFinite(score) ? Math.min(10, Math.max(0, score)) : null,
      vector: advisory.severity.vector ? advisory.severity.vector.slice(0, 200) : null,
    },
    affected: advisory.affected as unknown[],
    references: advisory.references
      .filter((reference) => /^https:\/\//.test(reference.url))
      .slice(0, 50),
    publishedAt: moment(advisory.publishedAt),
    modifiedAt: moment(advisory.modifiedAt) ?? now,
    withdrawnAt: moment(advisory.withdrawnAt),
    fetchedAt: now,
  };
}

export async function upsertAdvisories(
  db: DatabaseAccess,
  advisories: readonly FetchedAdvisory[],
  now: Date,
): Promise<number> {
  const rows = dedupeBy(
    advisories.flatMap((advisory) => advisoryRow(advisory, now) ?? []),
    (row) => row.id,
  );
  const a = schema.securityAdvisories;
  for (const batch of chunks(rows, 200)) {
    await db
      .insert(a)
      .values(batch)
      .onConflictDoUpdate({
        target: a.id,
        set: {
          aliases: sql`excluded.aliases`,
          cveIds: sql`excluded.cve_ids`,
          summary: sql`excluded.summary`,
          details: sql`excluded.details`,
          severity: sql`excluded.severity`,
          affected: sql`excluded.affected`,
          references: sql`excluded."references"`,
          publishedAt: sql`excluded.published_at`,
          modifiedAt: sql`excluded.modified_at`,
          withdrawnAt: sql`excluded.withdrawn_at`,
          fetchedAt: sql`excluded.fetched_at`,
        },
      });
  }
  return rows.length;
}

export type FeedOutcome = { ok: true; items: number } | { ok: false; error: string };

/** Records one feed attempt; error codes are fixed strings, never remote text. */
export async function recordFeed(
  db: DatabaseAccess,
  feed: SecurityFeed,
  outcome: FeedOutcome,
  now: Date,
): Promise<void> {
  const f = schema.securityFeedState;
  const success = outcome.ok
    ? { lastSuccessAt: now, lastError: null, items: outcome.items }
    : { lastError: outcome.error.slice(0, 60) };
  await db
    .insert(f)
    .values({ feed, lastAttemptAt: now, items: 0, ...success })
    .onConflictDoUpdate({ target: f.feed, set: { lastAttemptAt: now, ...success } });
}

/** Runs one feed call, recording a `FeedError` code before rethrowing it. */
export async function guarded<T>(
  record: (outcome: FeedOutcome) => Promise<void>,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const code = error instanceof FeedError ? error.code : "FEED_UNAVAILABLE";
    await record({ ok: false, error: code });
    throw error;
  }
}

/** Upserts KEV membership for listed CVEs and clears it on CVEs no longer listed. */
export async function applyKev(db: DatabaseAccess, entries: readonly KevEntry[], now: Date) {
  const valid = dedupeBy(
    entries.filter((entry) => /^CVE-\d{4}-\d{4,7}$/.test(entry.cveId)),
    (entry) => entry.cveId,
  );
  const s = schema.securitySignals;
  for (const batch of chunks(valid, CHUNK)) {
    await db
      .insert(s)
      .values(
        batch.map((entry) => ({
          cveId: entry.cveId,
          kev: {
            dateAdded: entry.dateAdded,
            dueDate: entry.dueDate,
            ransomware: entry.ransomware,
            vendor: entry.vendor.slice(0, 200),
            product: entry.product.slice(0, 200),
          },
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({ target: s.cveId, set: { kev: sql`excluded.kev`, updatedAt: now } });
  }
  const listed = new Set(valid.map((entry) => entry.cveId));
  const stale = (await db.select({ cveId: s.cveId }).from(s).where(isNotNull(s.kev)))
    .map((row) => row.cveId)
    .filter((cveId) => !listed.has(cveId));
  for (const batch of chunks(stale, CHUNK))
    await db.update(s).set({ kev: null, updatedAt: now }).where(inArray(s.cveId, batch));
  const bulletins = valid.map((entry) => ({
    id: `KEV-${entry.cveId}`,
    source: "cisa" as const,
    kind: "kev" as const,
    title:
      truncateBytes(`${entry.vendor} ${entry.product}: ${entry.name}`.trim(), 400) || entry.cveId,
    url: KEV_CATALOG_URL,
    publishedAt: moment(entry.dateAdded) ?? now,
    cveIds: [entry.cveId],
  }));
  await upsertBulletins(db, bulletins, now);
  return valid.length;
}

export async function applyEpss(db: DatabaseAccess, entries: readonly EpssEntry[], now: Date) {
  const valid = dedupeBy(
    entries.filter(
      (entry) =>
        /^CVE-\d{4}-\d{4,7}$/.test(entry.cveId) &&
        entry.score >= 0 &&
        entry.score <= 1 &&
        entry.percentile >= 0 &&
        entry.percentile <= 1,
    ),
    (entry) => entry.cveId,
  );
  const s = schema.securitySignals;
  for (const batch of chunks(valid, CHUNK)) {
    await db
      .insert(s)
      .values(
        batch.map((entry) => ({
          cveId: entry.cveId,
          epssScore: entry.score,
          epssPercentile: entry.percentile,
          epssDate: entry.date.slice(0, 32),
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: s.cveId,
        set: {
          epssScore: sql`excluded.epss_score`,
          epssPercentile: sql`excluded.epss_percentile`,
          epssDate: sql`excluded.epss_date`,
          updatedAt: now,
        },
      });
  }
  return valid.length;
}

type BulletinInput = Omit<FetchedBulletin, "publishedAt" | "summary"> & { publishedAt: Date };

/** Upserts bulletins; returns ids that did not exist before. Invalid entries are skipped. */
export async function upsertBulletins(
  db: DatabaseAccess,
  bulletins: readonly BulletinInput[],
  now: Date,
): Promise<string[]> {
  const valid = dedupeBy(
    bulletins.filter(
      (b) =>
        b.id.length >= 3 && b.id.length <= 80 && /^https:\/\//.test(b.url) && b.url.length <= 2048,
    ),
    (bulletin) => bulletin.id,
  );
  if (valid.length === 0) return [];
  const b = schema.securityBulletins;
  const known = new Set<string>();
  for (const batch of chunks(valid, CHUNK)) {
    const ids = batch.map((bulletin) => bulletin.id);
    for (const row of await db.select({ id: b.id }).from(b).where(inArray(b.id, ids)))
      known.add(row.id);
    await db
      .insert(b)
      .values(
        batch.map((bulletin) => ({
          ...bulletin,
          title: truncateBytes(bulletin.title.trim(), 400) || bulletin.id,
          cveIds: uniqueCves(bulletin.cveIds),
          fetchedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: b.id,
        set: { title: sql`excluded.title`, cveIds: sql`excluded.cve_ids`, fetchedAt: now },
      });
  }
  return valid.map((bulletin) => bulletin.id).filter((id) => !known.has(id));
}

export { chunks, moment };
