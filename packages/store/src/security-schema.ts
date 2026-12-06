import type {
  ExploitSignalsView,
  FindingPriority,
  FindingStatus,
  SecurityAssetKind,
  SecurityEcosystem,
  SecurityFeed,
  SecuritySeverity,
} from "@godseye/contracts";
import {
  boolean,
  doublePrecision,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const moment = (name: string) => timestamp(name, { withTimezone: true });
type Exposure = "public" | "private" | "unknown";
type Scope = "runtime" | "development" | "unknown";
type Severity = { level: SecuritySeverity; score: number | null; vector: string | null };

/** Something the platform runs and can inventory: an image, a repository, a host, a service. */
export const securityAssets = pgTable("security_assets", {
  id: uuid("id").primaryKey(),
  key: text("key").notNull().unique(),
  kind: text("kind").$type<SecurityAssetKind>().notNull(),
  label: text("label").notNull(),
  projectId: uuid("project_id"),
  environmentId: uuid("environment_id"),
  exposure: text("exposure").$type<Exposure>().notNull(),
  currentSnapshotId: uuid("current_snapshot_id"),
  createdAt: moment("created_at").notNull(),
  updatedAt: moment("updated_at").notNull(),
});

/** One immutable inventory observation of an asset. */
export const securitySnapshots = pgTable("security_snapshots", {
  id: uuid("id").primaryKey(),
  assetId: uuid("asset_id").notNull(),
  source: text("source")
    .$type<"sbom" | "lockfile" | "probe" | "package-manager" | "manual">()
    .notNull(),
  reference: text("reference").notNull(),
  digest: text("digest").notNull(),
  components: integer("components").notNull(),
  collectedAt: moment("collected_at").notNull(),
});

export const securityComponents = pgTable(
  "security_components",
  {
    snapshotId: uuid("snapshot_id").notNull(),
    ecosystem: text("ecosystem").$type<SecurityEcosystem>().notNull(),
    name: text("name").notNull(),
    version: text("version").notNull(),
    scope: text("scope").$type<Scope>().notNull(),
    direct: boolean("direct"),
  },
  (t) => [primaryKey({ columns: [t.snapshotId, t.ecosystem, t.name, t.version] })],
);

/** Normalized public advisory (OSV schema subset). `affected` keeps OSV ranges for local matching. */
export const securityAdvisories = pgTable("security_advisories", {
  id: text("id").primaryKey(),
  aliases: jsonb("aliases").$type<string[]>().notNull(),
  cveIds: jsonb("cve_ids").$type<string[]>().notNull(),
  summary: text("summary").notNull(),
  details: text("details").notNull(),
  severity: jsonb("severity").$type<Severity>().notNull(),
  affected: jsonb("affected").$type<unknown[]>().notNull(),
  references: jsonb("references").$type<{ type: string; url: string }[]>().notNull(),
  publishedAt: moment("published_at"),
  modifiedAt: moment("modified_at").notNull(),
  withdrawnAt: moment("withdrawn_at"),
  fetchedAt: moment("fetched_at").notNull(),
});

/** Exploitation signals per CVE: CISA KEV membership and FIRST EPSS. */
export const securitySignals = pgTable("security_signals", {
  cveId: text("cve_id").primaryKey(),
  kev: jsonb("kev").$type<ExploitSignalsView["kev"]>(),
  epssScore: doublePrecision("epss_score"),
  epssPercentile: doublePrecision("epss_percentile"),
  epssDate: text("epss_date"),
  updatedAt: moment("updated_at").notNull(),
});

/** Deterministic match of one asset component against one advisory. */
export const securityFindings = pgTable("security_findings", {
  id: uuid("id").primaryKey(),
  assetId: uuid("asset_id").notNull(),
  ecosystem: text("ecosystem").$type<SecurityEcosystem>().notNull(),
  component: text("component").notNull(),
  version: text("version").notNull(),
  scope: text("scope").$type<Scope>().notNull(),
  advisoryId: text("advisory_id").notNull(),
  priority: text("priority").$type<FindingPriority>().notNull(),
  reasons: jsonb("reasons").$type<string[]>().notNull(),
  fixedIn: text("fixed_in"),
  status: text("status").$type<FindingStatus>().notNull(),
  waiverUntil: moment("waiver_until"),
  note: text("note"),
  firstSeenAt: moment("first_seen_at").notNull(),
  lastSeenAt: moment("last_seen_at").notNull(),
  resolvedAt: moment("resolved_at"),
  notifiedAt: moment("notified_at"),
  revision: integer("revision").notNull(),
});

/** Public bulletins (CERT-FR avis/alertes, CISA) linked to CVEs. */
export const securityBulletins = pgTable("security_bulletins", {
  id: text("id").primaryKey(),
  source: text("source").$type<"cert-fr" | "cisa">().notNull(),
  kind: text("kind").$type<"avis" | "alerte" | "kev" | "advisory">().notNull(),
  title: text("title").notNull(),
  url: text("url").notNull(),
  publishedAt: moment("published_at").notNull(),
  cveIds: jsonb("cve_ids").$type<string[]>().notNull(),
  fetchedAt: moment("fetched_at").notNull(),
});

/** The CVE archive: one durable record per CVE the platform has looked at. */
export const securityDossiers = pgTable("security_dossiers", {
  cveId: text("cve_id").primaryKey(),
  title: text("title").notNull(),
  summary: text("summary").notNull(),
  severity: jsonb("severity").$type<Severity>().notNull(),
  advisoryIds: jsonb("advisory_ids").$type<string[]>().notNull(),
  affectsUs: text("affects_us").$type<"yes" | "no" | "unknown">().notNull(),
  firstArchivedAt: moment("first_archived_at").notNull(),
  updatedAt: moment("updated_at").notNull(),
  revision: integer("revision").notNull(),
});

/** Append-only source snapshots and analyses for a dossier; history is never rewritten. */
export const securityDossierEntries = pgTable("security_dossier_entries", {
  id: uuid("id").primaryKey(),
  cveId: text("cve_id").notNull(),
  kind: text("kind").$type<"source" | "analysis">().notNull(),
  source: text("source").notNull(),
  url: text("url"),
  text: text("text").notNull(),
  model: text("model"),
  agentTaskId: uuid("agent_task_id"),
  createdAt: moment("created_at").notNull(),
});

export const securityFeedState = pgTable("security_feed_state", {
  feed: text("feed").$type<SecurityFeed>().primaryKey(),
  cursor: text("cursor"),
  lastAttemptAt: moment("last_attempt_at"),
  lastSuccessAt: moment("last_success_at"),
  lastError: text("last_error"),
  items: integer("items").notNull(),
});
