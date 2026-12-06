import { CveId } from "@godseye/contracts";
import { z } from "zod";
import { type EpssEntry, FeedError, type KevEntry } from "../security-ports.js";
import type { FeedHttp } from "./http.js";
import { clean, TEXT_LIMITS } from "./text.js";

export const KEV_URL =
  "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";
export const KEV_MAX_BYTES = 32 * 1024 * 1024;
const EPSS_URL = "https://api.first.org/data/v1/epss";
export const EPSS_BATCH_SIZE = 100;

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}/);
const KevCatalog = z.object({ vulnerabilities: z.array(z.unknown()).max(100_000) });
const KevItem = z.object({
  cveID: CveId,
  vendorProject: z.string(),
  product: z.string(),
  vulnerabilityName: z.string(),
  dateAdded: Day,
  dueDate: Day.nullable().optional(),
  knownRansomwareCampaignUse: z.string().optional(),
  notes: z.string().optional(),
});

/** CISA KEV catalog. Malformed entries are skipped; a catalog with no valid entry is invalid. */
export async function fetchKev(http: FeedHttp): Promise<KevEntry[]> {
  const raw = await http.json("cisa-kev", KEV_URL, { maxBytes: KEV_MAX_BYTES });
  const catalog = KevCatalog.safeParse(raw);
  if (!catalog.success) throw new FeedError("FEED_INVALID", "cisa-kev");
  const entries = catalog.data.vulnerabilities.flatMap((item): KevEntry[] => {
    const parsed = KevItem.safeParse(item);
    if (!parsed.success) return [];
    const entry = parsed.data;
    return [
      {
        cveId: entry.cveID,
        vendor: clean(entry.vendorProject, TEXT_LIMITS.label),
        product: clean(entry.product, TEXT_LIMITS.label),
        name: clean(entry.vulnerabilityName, TEXT_LIMITS.title),
        dateAdded: entry.dateAdded.slice(0, 10),
        dueDate: entry.dueDate ? entry.dueDate.slice(0, 10) : null,
        ransomware: entry.knownRansomwareCampaignUse === "Known",
        notes: clean(entry.notes ?? "", TEXT_LIMITS.summary),
      },
    ];
  });
  if (catalog.data.vulnerabilities.length > 0 && entries.length === 0)
    throw new FeedError("FEED_INVALID", "cisa-kev");
  return entries;
}

const Probability = z
  .string()
  .regex(/^\d+(\.\d+)?(e-?\d+)?$/i)
  .transform(Number)
  .pipe(z.number().min(0).max(1));
const EpssResponse = z.object({
  data: z.array(z.object({ cve: CveId, epss: Probability, percentile: Probability, date: Day })),
});

/** EPSS scores; invalid ids are dropped, larger inputs are split into calls of 100. */
export async function fetchEpss(http: FeedHttp, cveIds: readonly string[]): Promise<EpssEntry[]> {
  const ids = [...new Set(cveIds)].filter((id) => CveId.safeParse(id).success);
  const out: EpssEntry[] = [];
  for (let start = 0; start < ids.length; start += EPSS_BATCH_SIZE) {
    const chunk = ids.slice(start, start + EPSS_BATCH_SIZE);
    const raw = await http.json("epss", `${EPSS_URL}?cve=${chunk.join(",")}`);
    const parsed = EpssResponse.safeParse(raw);
    if (!parsed.success) throw new FeedError("FEED_INVALID", "epss");
    for (const row of parsed.data.data)
      out.push({
        cveId: row.cve,
        score: row.epss,
        percentile: row.percentile,
        date: row.date.slice(0, 10),
      });
  }
  return out;
}
