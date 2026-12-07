import { CveId } from "@godseye/contracts";
import { z } from "zod";
import { FeedError, type FetchedBulletin } from "../security-ports.js";
import type { FeedHttp } from "./http.js";
import { readRss } from "./rss.js";
import { clean, extractCves, plainText, TEXT_LIMITS } from "./text.js";

const CERT_FR = "https://www.cert.ssi.gouv.fr";
export const CERT_FR_FEEDS = [`${CERT_FR}/avis/feed/`, `${CERT_FR}/alerte/feed/`] as const;
export const CERT_FR_LIMITS = {
  bulletins: 60,
  detailLookups: 20,
  feedBytes: 4 * 1024 * 1024,
  detailBytes: 2 * 1024 * 1024,
} as const;

const BULLETIN_URL =
  /^https:\/\/www\.cert\.ssi\.gouv\.fr\/(avis|alerte)\/(CERTFR-\d{4}-(?:AVI|ALE)-\d{3,5})\/?$/;
const BulletinDetail = z.object({
  cves: z
    .array(z.object({ name: z.string().max(32) }))
    .max(5_000)
    .default([]),
});

export interface CertFrResult {
  bulletins: FetchedBulletin[];
  /** Per-bulletin JSON lookups that failed (the bulletin is still returned, without CVE ids). */
  detailFailures: number;
}

/** Latest avis and alertes, newest first; CVE ids come from the text, else from the bulletin JSON. */
export async function fetchCertFr(http: FeedHttp): Promise<CertFrResult> {
  const feeds = await Promise.all(
    CERT_FR_FEEDS.map((url) => http.text("cert-fr", url, { maxBytes: CERT_FR_LIMITS.feedBytes })),
  );
  const byId = new Map<string, FetchedBulletin>();
  for (const xml of feeds) {
    const items = readRss(xml ?? "");
    if (items === null) throw new FeedError("FEED_INVALID", "cert-fr");
    for (const item of items) {
      const bulletin = toBulletin(item);
      if (bulletin && !byId.has(bulletin.id)) byId.set(bulletin.id, bulletin);
    }
  }
  const bulletins = [...byId.values()]
    .sort(
      (left, right) =>
        right.publishedAt.localeCompare(left.publishedAt) || right.id.localeCompare(left.id),
    )
    .slice(0, CERT_FR_LIMITS.bulletins);
  const detailFailures = await completeCves(http, bulletins);
  return { bulletins, detailFailures };
}

function toBulletin(item: {
  title: string;
  link: string;
  pubDate: string;
  description: string;
}): FetchedBulletin | null {
  const match = BULLETIN_URL.exec(item.link.trim());
  const published = Date.parse(item.pubDate);
  if (!match || Number.isNaN(published)) return null;
  const [, section, id] = match as unknown as [string, "avis" | "alerte", string];
  const title = clean(plainText(item.title), TEXT_LIMITS.title);
  const summary = clean(plainText(item.description), TEXT_LIMITS.summary);
  return {
    id,
    source: "cert-fr",
    kind: section,
    title: title || id,
    url: `${CERT_FR}/${section}/${id}/`,
    publishedAt: new Date(published).toISOString(),
    cveIds: extractCves(`${title}\n${summary}`),
    summary,
  };
}

/** Fills CVE ids for bulletins whose text names none, bounded; returns the failure count. */
async function completeCves(http: FeedHttp, bulletins: FetchedBulletin[]): Promise<number> {
  const missing = bulletins
    .filter((bulletin) => bulletin.cveIds.length === 0)
    .slice(0, CERT_FR_LIMITS.detailLookups);
  let failures = 0;
  for (const bulletin of missing) {
    const ids = await detailCves(http, bulletin.url);
    if (ids === null) failures += 1;
    else bulletin.cveIds = ids;
  }
  return failures;
}

/** CVE ids from `<bulletin>/json/`; null on any failure (that single bulletin is skipped). */
async function detailCves(http: FeedHttp, url: string): Promise<string[] | null> {
  let raw: unknown;
  try {
    raw = await http.json("cert-fr", `${url}json/`, {
      maxBytes: CERT_FR_LIMITS.detailBytes,
      allowNotFound: true,
    });
  } catch (error) {
    if (error instanceof FeedError) return null;
    throw error;
  }
  const parsed = BulletinDetail.safeParse(raw);
  if (raw === null || !parsed.success) return null;
  const ids = parsed.data.cves
    .map((cve) => cve.name.trim())
    .filter((name) => CveId.safeParse(name).success);
  return [...new Set(ids)].sort();
}
