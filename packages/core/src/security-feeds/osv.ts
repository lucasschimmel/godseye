import { AdvisoryId } from "@godseye/contracts";
import { FeedError, type FetchedAdvisory, type PackageRef } from "../security-ports.js";
import type { FeedHttp } from "./http.js";
import { OsvVulnerability, QueryBatchResponse, toFetchedAdvisory } from "./osv-schema.js";

const OSV_API = "https://api.osv.dev/v1";
/** OSV accepts at most 1000 queries per batch. */
export const OSV_BATCH_SIZE = 1_000;
/** Pagination bound per package query. */
export const OSV_MAX_PAGES = 10;

interface PendingQuery {
  index: number;
  ref: PackageRef;
  pageToken?: string;
  pages: number;
}

/** Advisory ids per input component, in input order; `generic` components are never sent. */
export async function queryAdvisories(
  http: FeedHttp,
  components: readonly PackageRef[],
): Promise<string[][]> {
  const results: Set<string>[] = components.map(() => new Set<string>());
  let pending: PendingQuery[] = components.flatMap((ref, index) =>
    ref.ecosystem === "generic" ? [] : [{ index, ref, pages: 0 }],
  );
  while (pending.length > 0) {
    const next: PendingQuery[] = [];
    for (let start = 0; start < pending.length; start += OSV_BATCH_SIZE) {
      const chunk = pending.slice(start, start + OSV_BATCH_SIZE);
      next.push(...(await runBatch(http, chunk, results)));
    }
    pending = next;
  }
  return results.map((ids) => [...ids]);
}

async function runBatch(
  http: FeedHttp,
  chunk: PendingQuery[],
  results: Set<string>[],
): Promise<PendingQuery[]> {
  const queries = chunk.map(({ ref, pageToken }) => ({
    package: { ecosystem: ref.ecosystem, name: ref.name },
    version: ref.version,
    ...(pageToken ? { page_token: pageToken } : {}),
  }));
  const raw = await http.json("osv", `${OSV_API}/querybatch`, {
    method: "POST",
    body: { queries },
  });
  const parsed = QueryBatchResponse.safeParse(raw);
  if (!parsed.success || parsed.data.results.length !== chunk.length)
    throw new FeedError("FEED_INVALID", "osv");
  const followUps: PendingQuery[] = [];
  parsed.data.results.forEach((result, position) => {
    const query = chunk[position] as PendingQuery;
    for (const vuln of result.vulns ?? []) {
      if (AdvisoryId.safeParse(vuln.id).success) results[query.index]?.add(vuln.id);
    }
    const pages = query.pages + 1;
    if (result.next_page_token && pages < OSV_MAX_PAGES)
      followUps.push({
        index: query.index,
        ref: query.ref,
        pageToken: result.next_page_token,
        pages,
      });
  });
  return followUps;
}

/** Full OSV record; null when OSV does not know the id (or the id is not a valid advisory id). */
export async function fetchAdvisory(http: FeedHttp, id: string): Promise<FetchedAdvisory | null> {
  if (!AdvisoryId.safeParse(id).success) return null;
  const raw = await http.json("osv", `${OSV_API}/vulns/${encodeURIComponent(id)}`, {
    allowNotFound: true,
  });
  if (raw === null) return null;
  const parsed = OsvVulnerability.safeParse(raw);
  if (!parsed.success || !AdvisoryId.safeParse(parsed.data.id).success)
    throw new FeedError("FEED_INVALID", "osv");
  return toFetchedAdvisory(parsed.data);
}
