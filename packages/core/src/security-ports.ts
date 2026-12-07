import type {
  CveDossierView,
  DossierSource,
  InventoryComponentInput,
  SecurityBulletinView,
  SecurityFeed,
  SecurityFindingView,
  SubmitInventoryInput,
} from "@godseye/contracts";
import type { z } from "zod";

/**
 * Seams between the vulnerability knowledge plane (`security.ts`), its network feeds
 * (`security-feeds/`) and the watch engine (`watches.ts`). Each side is built and tested alone
 * against these types; wiring happens in `InfrastructureEngine`.
 */

/** Normalized advisory as fetched from OSV (subset of the OSV schema). */
export interface FetchedAdvisory {
  id: string;
  aliases: string[];
  summary: string;
  details: string;
  /** CVSS v3/v4 base score when known, plus the raw vector. */
  severity: {
    score: number | null;
    vector: string | null;
    /** Level declared by the source (GHSA `database_specific.severity`), when present. */
    level?: "critical" | "high" | "medium" | "low" | null;
  };
  /** OSV `affected` entries, kept verbatim (validated shape) for local range evaluation. */
  affected: OsvAffected[];
  references: { type: string; url: string }[];
  publishedAt: string | null;
  modifiedAt: string;
  withdrawnAt: string | null;
}
export interface OsvAffected {
  package: { ecosystem: string; name: string; purl?: string };
  ranges?: { type: "SEMVER" | "ECOSYSTEM" | "GIT"; events: OsvEvent[] }[];
  versions?: string[];
  database_specific?: Record<string, unknown>;
}
export type OsvEvent =
  | { introduced: string }
  | { fixed: string }
  | { last_affected: string }
  | { limit: string };

export interface KevEntry {
  cveId: string;
  vendor: string;
  product: string;
  name: string;
  dateAdded: string;
  dueDate: string | null;
  ransomware: boolean;
  notes: string;
}
export interface EpssEntry {
  cveId: string;
  score: number;
  percentile: number;
  date: string;
}
export type FetchedBulletin = Omit<SecurityBulletinView, "publishedAt"> & {
  publishedAt: string;
  /** Short plain-text description, already stripped of markup; untrusted data. */
  summary: string;
};

/** Fixed failure codes surfaced on feed state and watch runs; never remote text. */
export type FeedFailure = "FEED_UNAVAILABLE" | "FEED_INVALID" | "SOURCE_BLOCKED" | "TIMED_OUT";
export class FeedError extends Error {
  constructor(
    readonly code: FeedFailure,
    readonly feed: SecurityFeed,
  ) {
    super(`${feed} feed failed: ${code}`);
    this.name = "FeedError";
  }
}

/** Network side. Every method is bounded (hosts, bytes, time) and side-effect free locally. */
export interface SecurityFeeds {
  /** Advisory ids affecting each package version (OSV querybatch); order matches the input. */
  queryAdvisories(components: readonly PackageRef[]): Promise<string[][]>;
  /** Full advisory by OSV id or CVE id; null when OSV does not know it. */
  advisory(id: string): Promise<FetchedAdvisory | null>;
  /** Full CISA Known Exploited Vulnerabilities catalog. */
  kev(): Promise<KevEntry[]>;
  /** EPSS scores for at most 100 CVEs per call. */
  epss(cveIds: readonly string[]): Promise<EpssEntry[]>;
  /** NVD description/CVSS for one CVE, as a dossier source; null when unknown. */
  nvd(cveId: string): Promise<z.infer<typeof DossierSource> | null>;
  /** Latest CERT-FR avis and alertes (RSS), newest first, with their CVE ids. */
  certFr(): Promise<FetchedBulletin[]>;
}
export interface PackageRef {
  ecosystem: InventoryComponentInput["ecosystem"];
  name: string;
  version: string;
}

/** Knowledge side as seen by the watch engine and Hermes grounding (no owner actor needed). */
export interface SecurityKnowledge {
  submitInventorySystem(
    input: SubmitInventoryInput,
  ): Promise<{ assetId: string; changed: boolean }>;
  /** Refresh advisories for every current component, recompute findings; returns new/fixed ids. */
  matchSystem(): Promise<{ opened: string[]; fixed: string[]; reopened: string[] }>;
  refreshSignalsSystem(): Promise<{ kev: number; epss: number }>;
  refreshBulletinsSystem(): Promise<{ added: string[] }>;
  archiveSystem(cveId: string): Promise<CveDossierView>;
  addAnalysisSystem(
    cveId: string,
    analysis: {
      author: "hermes" | "deterministic";
      text: string;
      model: string | null;
      agentTaskId: string | null;
    },
  ): Promise<CveDossierView>;
  findingsSystem(filter: {
    open?: boolean;
    minimumPriority?: "P1" | "P2" | "P3" | "P4";
    cveId?: string;
    projectId?: string;
    limit: number;
  }): Promise<SecurityFindingView[]>;
  dossierSystem(cveId: string): Promise<CveDossierView | null>;
  markNotifiedSystem(findingIds: readonly string[]): Promise<void>;
}
