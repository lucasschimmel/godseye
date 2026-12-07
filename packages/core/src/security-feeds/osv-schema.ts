import { z } from "zod";
import type { FetchedAdvisory, OsvAffected, OsvEvent } from "../security-ports.js";
import { cvss3BaseScore } from "./cvss.js";
import { clean, TEXT_LIMITS } from "./text.js";

/** OSV payload schemas: lenient on unknown fields (stripped), strict on the fields we read. */
const Short = z.string().max(256);
const Moment = z.string().max(64);

export const QueryBatchResponse = z.object({
  results: z.array(
    z.object({
      vulns: z.array(z.object({ id: Short })).optional(),
      next_page_token: z.string().max(4_096).optional(),
    }),
  ),
});

const Event = z.object({
  introduced: Short.optional(),
  fixed: Short.optional(),
  last_affected: Short.optional(),
  limit: Short.optional(),
});
const Range = z.object({ type: z.string().max(32), events: z.array(Event).max(1_000) });
const Affected = z.object({
  package: z
    .object({
      ecosystem: Short,
      name: z.string().max(1_024),
      purl: z.string().max(2_048).optional(),
    })
    .optional(),
  ranges: z.array(Range).max(200).optional(),
  versions: z.array(Short).max(50_000).optional(),
  database_specific: z.record(z.string(), z.unknown()).optional(),
});

export const OsvVulnerability = z.object({
  id: Short,
  aliases: z.array(Short).max(200).optional(),
  summary: z.string().optional(),
  details: z.string().optional(),
  severity: z.array(z.object({ type: z.string().max(32), score: z.string().max(512) })).optional(),
  affected: z.array(Affected).max(5_000).optional(),
  references: z
    .array(z.object({ type: z.string().max(32), url: z.string().max(TEXT_LIMITS.url) }))
    .optional(),
  published: Moment.optional(),
  modified: Moment,
  withdrawn: Moment.optional(),
  database_specific: z.record(z.string(), z.unknown()).optional(),
});
type OsvVulnerabilityInput = z.infer<typeof OsvVulnerability>;

const RANGE_TYPES = new Set(["SEMVER", "ECOSYSTEM", "GIT"]);
const SOURCE_LEVELS: Record<string, NonNullable<FetchedAdvisory["severity"]["level"]>> = {
  LOW: "low",
  MODERATE: "medium",
  MEDIUM: "medium",
  HIGH: "high",
  CRITICAL: "critical",
};

export function toFetchedAdvisory(vuln: OsvVulnerabilityInput): FetchedAdvisory {
  return {
    id: vuln.id,
    aliases: vuln.aliases ?? [],
    summary: clean(vuln.summary ?? "", TEXT_LIMITS.summary),
    details: clean(vuln.details ?? "", TEXT_LIMITS.details),
    severity: severityOf(vuln),
    affected: (vuln.affected ?? []).flatMap(toAffected),
    references: (vuln.references ?? [])
      .filter(
        (reference) => reference.url.startsWith("https://") || reference.url.startsWith("http://"),
      )
      .slice(0, 100),
    publishedAt: vuln.published ?? null,
    modifiedAt: vuln.modified,
    withdrawnAt: vuln.withdrawn ?? null,
  };
}

/** Prefers a CVSS v3 vector (score computed locally), then v4 (vector only). */
function severityOf(vuln: OsvVulnerabilityInput): FetchedAdvisory["severity"] {
  const entries = vuln.severity ?? [];
  const v3 = entries.find((entry) => entry.type === "CVSS_V3" && entry.score.startsWith("CVSS:3."));
  const v4 = entries.find((entry) => entry.type === "CVSS_V4" && entry.score.startsWith("CVSS:4."));
  const declared = vuln.database_specific?.severity;
  const level =
    typeof declared === "string" ? (SOURCE_LEVELS[declared.toUpperCase()] ?? null) : null;
  if (v3) {
    const vector = clean(v3.score, TEXT_LIMITS.vector);
    return { score: cvss3BaseScore(vector), vector, level };
  }
  if (v4) return { score: null, vector: clean(v4.score, TEXT_LIMITS.vector), level };
  return { score: null, vector: null, level };
}

function toAffected(entry: z.infer<typeof Affected>): OsvAffected[] {
  if (!entry.package) return [];
  const ranges = (entry.ranges ?? [])
    .filter((range) => RANGE_TYPES.has(range.type))
    .map((range) => ({
      type: range.type as "SEMVER" | "ECOSYSTEM" | "GIT",
      events: range.events.flatMap(toEvent),
    }));
  const affected: OsvAffected = { package: entry.package, ranges };
  if (entry.versions) affected.versions = entry.versions;
  if (entry.database_specific) affected.database_specific = entry.database_specific;
  return [affected];
}

function toEvent(event: z.infer<typeof Event>): OsvEvent[] {
  if (event.introduced !== undefined) return [{ introduced: event.introduced }];
  if (event.fixed !== undefined) return [{ fixed: event.fixed }];
  if (event.last_affected !== undefined) return [{ last_affected: event.last_affected }];
  if (event.limit !== undefined) return [{ limit: event.limit }];
  return [];
}
