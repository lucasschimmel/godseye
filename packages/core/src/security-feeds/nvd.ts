import { CveId, type DossierSource } from "@godseye/contracts";
import { z } from "zod";
import { FeedError } from "../security-ports.js";
import type { FeedHttp } from "./http.js";
import { clean, TEXT_LIMITS, truncateBytes } from "./text.js";

const NVD_API = "https://services.nvd.nist.gov/rest/json/cves/2.0";
/** NVD public limits: 5 requests / 30 s without a key, 50 / 30 s with one. */
export const NVD_SPACING_MS = { anonymous: 6_000, withKey: 600 } as const;

const Metric = z.object({
  type: z.string().optional(),
  cvssData: z.object({
    version: z.string().max(8),
    vectorString: z.string().max(256),
    baseScore: z.number().min(0).max(10),
  }),
});
const NvdResponse = z.object({
  vulnerabilities: z.array(
    z.object({
      cve: z.object({
        id: CveId,
        descriptions: z.array(z.object({ lang: z.string(), value: z.string() })).default([]),
        metrics: z
          .object({
            cvssMetricV40: z.array(Metric).optional(),
            cvssMetricV31: z.array(Metric).optional(),
            cvssMetricV30: z.array(Metric).optional(),
          })
          .optional(),
        weaknesses: z
          .array(
            z.object({ description: z.array(z.object({ lang: z.string(), value: z.string() })) }),
          )
          .optional(),
      }),
    }),
  ),
});
type NvdCve = z.infer<typeof NvdResponse>["vulnerabilities"][number]["cve"];

/** Serializes calls so consecutive requests start at least `spacingMs` apart. */
export class RateGate {
  private tail: Promise<void> = Promise.resolve();
  private last = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly spacingMs: number,
    private readonly now: () => Date,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      const wait = this.last + this.spacingMs - this.now().getTime();
      if (wait > 0) await this.sleep(wait);
      this.last = this.now().getTime();
      return task();
    });
    // The queue only orders starts; each caller still receives its own outcome through `result`.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export interface NvdOptions {
  apiKey?: string;
  now: () => Date;
  gate: RateGate;
}
type NvdSource = z.infer<typeof DossierSource>;

/** NVD record as a bounded dossier excerpt; null when NVD does not know the CVE. */
export async function fetchNvd(
  http: FeedHttp,
  cveId: string,
  options: NvdOptions,
): Promise<NvdSource | null> {
  if (!CveId.safeParse(cveId).success) return null;
  const headers: Record<string, string> = options.apiKey ? { apiKey: options.apiKey } : {};
  const raw = await options.gate.run(() =>
    http.json("nvd", `${NVD_API}?cveId=${cveId}`, { headers, allowNotFound: true }),
  );
  if (raw === null) return null;
  const parsed = NvdResponse.safeParse(raw);
  if (!parsed.success) throw new FeedError("FEED_INVALID", "nvd");
  const cve = parsed.data.vulnerabilities.find((entry) => entry.cve.id === cveId)?.cve;
  if (!cve) return null;
  return {
    source: "nvd",
    url: `https://nvd.nist.gov/vuln/detail/${cveId}`,
    fetchedAt: options.now().toISOString(),
    excerpt: truncateBytes(excerptOf(cve), TEXT_LIMITS.excerptBytes),
  };
}

function excerptOf(cve: NvdCve): string {
  const description = cve.descriptions.find((entry) => entry.lang === "en")?.value ?? "";
  const lines = [clean(description, TEXT_LIMITS.summary).replace(/\s+/g, " ").trim()];
  const metric = preferredMetric(cve);
  if (metric) {
    const data = metric.cvssData;
    lines.push(
      `CVSS ${clean(data.version, 8)}: ${data.baseScore} ${clean(data.vectorString, TEXT_LIMITS.vector)}`,
    );
  }
  const cwes = [
    ...new Set(
      (cve.weaknesses ?? [])
        .flatMap((weakness) => weakness.description.map((entry) => entry.value))
        .filter((value) => /^CWE-\d{1,5}$/.test(value)),
    ),
  ];
  if (cwes.length > 0) lines.push(`CWE: ${cwes.join(", ")}`);
  return lines.filter((line) => line.length > 0).join("\n");
}

/** CVSS v3.1, then v3.0, then v4.0; the NVD "Primary" metric wins within a version. */
function preferredMetric(cve: NvdCve): z.infer<typeof Metric> | undefined {
  const metrics = cve.metrics;
  for (const list of [metrics?.cvssMetricV31, metrics?.cvssMetricV30, metrics?.cvssMetricV40]) {
    if (list && list.length > 0) return list.find((metric) => metric.type === "Primary") ?? list[0];
  }
  return undefined;
}
