import type { SecurityFeed } from "@godseye/contracts";
import { type Store, schema } from "@godseye/store";
import { eq, inArray } from "drizzle-orm";
import { write as journalWrite } from "./journal.js";
import { OPEN_STATUSES, uniqueCves } from "./security-data.js";
import { type Evaluation, evaluateAll, recomputePriorities } from "./security-findings.js";
import {
  applyEpss,
  applyKev,
  chunks,
  type FeedOutcome,
  guarded,
  moment,
  recordFeed,
  upsertAdvisories,
  upsertBulletins,
} from "./security-mirror.js";
import type { EpssEntry, FetchedAdvisory, PackageRef, SecurityFeeds } from "./security-ports.js";

/** Bounds of one advisory-mirror run (OSV is queried for our packages only). */
export const MIRROR_LIMITS = {
  queryBatch: 500,
  fetchConcurrency: 4,
  newAdvisoriesPerRun: 2_000,
  epssBatch: 100,
  /** A stored advisory older than this is fetched again when OSV still lists it. */
  refreshAfterMs: 24 * 60 * 60 * 1000,
} as const;

export interface RunContext {
  store: Store;
  feeds: SecurityFeeds;
  now: () => Date;
}

const recorder = (context: RunContext, feed: SecurityFeed) => (outcome: FeedOutcome) =>
  recordFeed(context.store.db, feed, outcome, context.now());

/** Runs `work` over `items` with at most `width` calls in flight; results keep input order. */
export async function boundedMap<T, R>(
  items: readonly T[],
  width: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  return results;
}

async function currentPackages(store: Store): Promise<PackageRef[]> {
  const c = schema.securityComponents;
  return store.db
    .select({ ecosystem: c.ecosystem, name: c.name, version: c.version })
    .from(c)
    .innerJoin(schema.securityAssets, eq(schema.securityAssets.currentSnapshotId, c.snapshotId))
    .groupBy(c.ecosystem, c.name, c.version)
    .orderBy(c.ecosystem, c.name, c.version);
}

/** Mirrors the OSV advisories that name our current packages (missing or stale ones only). */
export async function syncAdvisories(context: RunContext): Promise<number> {
  const record = recorder(context, "osv");
  const ids = new Set<string>();
  for (const batch of chunks(await currentPackages(context.store), MIRROR_LIMITS.queryBatch)) {
    const result = await guarded(record, () => context.feeds.queryAdvisories(batch));
    for (const list of result) for (const id of list) ids.add(id);
  }
  const a = schema.securityAdvisories;
  const known = new Map<string, Date>();
  for (const batch of chunks([...ids], 500))
    for (const row of await context.store.db
      .select({ id: a.id, fetchedAt: a.fetchedAt })
      .from(a)
      .where(inArray(a.id, batch)))
      known.set(row.id, row.fetchedAt);
  const cutoff = context.now().getTime() - MIRROR_LIMITS.refreshAfterMs;
  const missing = [...ids].filter((id) => !known.has(id));
  const stale = [...ids].filter((id) => (known.get(id)?.getTime() ?? cutoff) < cutoff);
  const wanted = [...missing, ...stale].slice(0, MIRROR_LIMITS.newAdvisoriesPerRun);
  const fetched = await boundedMap(wanted, MIRROR_LIMITS.fetchConcurrency, (id) =>
    guarded(record, () => context.feeds.advisory(id)),
  );
  const present = fetched.filter((item): item is FetchedAdvisory => item !== null);
  const stored = await journalWrite(context.store, (tx) =>
    upsertAdvisories(tx, present, context.now()),
  );
  await record({ ok: true, items: stored });
  return stored;
}

/** Re-evaluates every asset against the stored advisories. */
export function evaluateEverything(store: Store, now: Date): Promise<Evaluation> {
  return journalWrite(store, (tx) => evaluateAll(tx, now));
}

/** CVEs that matter now: those of open findings and of archived dossiers. */
async function watchedCves(store: Store): Promise<string[]> {
  const f = schema.securityFindings;
  const open = await store.db
    .select({ cveIds: schema.securityAdvisories.cveIds })
    .from(f)
    .innerJoin(schema.securityAdvisories, eq(schema.securityAdvisories.id, f.advisoryId))
    .where(inArray(f.status, [...OPEN_STATUSES]));
  const dossiers = await store.db
    .select({ cveId: schema.securityDossiers.cveId })
    .from(schema.securityDossiers);
  return uniqueCves([...open.flatMap((row) => row.cveIds), ...dossiers.map((row) => row.cveId)]);
}

export async function refreshSignals(context: RunContext): Promise<{ kev: number; epss: number }> {
  const kevRecord = recorder(context, "cisa-kev");
  const entries = await guarded(kevRecord, () => context.feeds.kev());
  const kev = await journalWrite(context.store, (tx) => applyKev(tx, entries, context.now()));
  await kevRecord({ ok: true, items: kev });
  const epssRecord = recorder(context, "epss");
  const scores: EpssEntry[] = [];
  for (const batch of chunks(await watchedCves(context.store), MIRROR_LIMITS.epssBatch))
    scores.push(...(await guarded(epssRecord, () => context.feeds.epss(batch))));
  const epss = await journalWrite(context.store, (tx) => applyEpss(tx, scores, context.now()));
  await epssRecord({ ok: true, items: epss });
  await journalWrite(context.store, (tx) => recomputePriorities(tx));
  return { kev, epss };
}

/** Stores the latest CERT-FR bulletins; returns new ids and CVEs matching open findings. */
export async function refreshBulletins(
  context: RunContext,
): Promise<{ added: string[]; matchingCves: string[] }> {
  const record = recorder(context, "cert-fr");
  const fetched = await guarded(record, () => context.feeds.certFr());
  const now = context.now();
  const added = await journalWrite(context.store, (tx) =>
    upsertBulletins(
      tx,
      fetched.map((bulletin) => ({
        id: bulletin.id,
        source: bulletin.source,
        kind: bulletin.kind,
        title: bulletin.title,
        url: bulletin.url,
        cveIds: bulletin.cveIds,
        publishedAt: moment(bulletin.publishedAt) ?? now,
      })),
      now,
    ),
  );
  await record({ ok: true, items: fetched.length });
  const mentioned = new Set(fetched.flatMap((bulletin) => uniqueCves(bulletin.cveIds)));
  const f = schema.securityFindings;
  const open = await context.store.db
    .select({ cveIds: schema.securityAdvisories.cveIds })
    .from(f)
    .innerJoin(schema.securityAdvisories, eq(schema.securityAdvisories.id, f.advisoryId))
    .where(inArray(f.status, [...OPEN_STATUSES]));
  const matchingCves = uniqueCves(open.flatMap((row) => row.cveIds)).filter((cve) =>
    mentioned.has(cve),
  );
  return { added, matchingCves };
}
