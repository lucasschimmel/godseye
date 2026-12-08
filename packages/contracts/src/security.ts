import { z } from "zod";

/**
 * Vulnerability knowledge plane (ADR-022): what the platform runs (inventory), what is publicly
 * known (advisories, exploitation signals, CERT-FR and CISA bulletins), the deterministic matches
 * between the two (findings) and the long-lived CVE archive (dossiers). Matching is computed by
 * code; Hermes only annotates dossiers and findings.
 */
const Id = z.string().uuid();
const Moment = z.string().datetime();
const Revision = z.number().int().positive();
const Text = (max: number) => z.string().trim().min(1).max(max);

/** OSV ecosystem names accepted in an inventory; matching uses the same names. */
export const SECURITY_ECOSYSTEMS = [
  "npm",
  "PyPI",
  "crates.io",
  "Go",
  "Packagist",
  "RubyGems",
  "Maven",
  "NuGet",
  "Debian",
  "Ubuntu",
  "Alpine",
  "GitHub Actions",
  "generic",
] as const;
export type SecurityEcosystem = (typeof SECURITY_ECOSYSTEMS)[number];
export const SECURITY_ASSET_KINDS = ["image", "repository", "platform", "service", "host"] as const;
export type SecurityAssetKind = (typeof SECURITY_ASSET_KINDS)[number];
export const SECURITY_EXPOSURES = ["public", "private", "unknown"] as const;
export const INVENTORY_SOURCES = [
  "sbom",
  "lockfile",
  "probe",
  "package-manager",
  "manual",
] as const;
export const COMPONENT_SCOPES = ["runtime", "development", "unknown"] as const;
export const SECURITY_SEVERITIES = ["critical", "high", "medium", "low", "unknown"] as const;
export type SecuritySeverity = (typeof SECURITY_SEVERITIES)[number];
export const FINDING_PRIORITIES = ["P1", "P2", "P3", "P4"] as const;
export type FindingPriority = (typeof FINDING_PRIORITIES)[number];
/**
 * `fixed` is set only by a later inventory snapshot that no longer contains the vulnerable version;
 * `waived` re-opens automatically at `waiverUntil`.
 */
export const FINDING_STATUSES = [
  "new",
  "triaged",
  "fix_proposed",
  "fixed",
  "waived",
  "false_positive",
] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];
/** Fixed reason codes explaining a computed priority. */
export const FINDING_REASONS = [
  "severity-critical",
  "severity-high",
  "severity-medium",
  "severity-low",
  "severity-unknown",
  "kev",
  "kev-ransomware",
  "epss-high",
  "exposed",
  "development-only",
  "fix-available",
  /** OSV names the package, but no local comparator could confirm the version range. */
  "range-unverified",
] as const;
export const SECURITY_FEEDS = ["osv", "cisa-kev", "epss", "nvd", "cert-fr"] as const;
export type SecurityFeed = (typeof SECURITY_FEEDS)[number];
export const BULLETIN_SOURCES = ["cert-fr", "cisa"] as const;
export const BULLETIN_KINDS = ["avis", "alerte", "kev", "advisory"] as const;
export const DOSSIER_SOURCES = [
  "osv",
  "nvd",
  "cisa-kev",
  "epss",
  "cert-fr",
  "ghsa",
  "owner",
] as const;
export const DOSSIER_AUTHORS = ["deterministic", "hermes", "owner"] as const;
export const AFFECTS_US = ["yes", "no", "unknown"] as const;

/** Inventory bounds: one submission describes one asset snapshot. */
export const SECURITY_LIMITS = {
  componentsPerSnapshot: 20_000,
  snapshotsRetainedPerAsset: 10,
  assets: 500,
  pageSize: 100,
  dossierAnalysisBytes: 32_768,
  dossierExcerptBytes: 4_096,
  noteBytes: 8_192,
  waiverMaxDays: 180,
} as const;

export const CveId = z.string().regex(/^CVE-\d{4}-\d{4,7}$/);
/** OSV identifiers (GHSA-…, PYSEC-…, RUSTSEC-…, DSA-…, CVE-…). */
export const AdvisoryId = z.string().regex(/^[A-Za-z][A-Za-z0-9._:-]{2,79}$/);
export const AssetKey = z.string().regex(/^[a-z][a-z0-9-]{0,15}:[a-zA-Z0-9._/@:+-]{1,180}$/);

export const InventoryComponent = z
  .object({
    ecosystem: z.enum(SECURITY_ECOSYSTEMS),
    name: Text(214),
    version: Text(128),
    scope: z.enum(COMPONENT_SCOPES).default("unknown"),
    direct: z.boolean().nullable().default(null),
  })
  .strict();
export type InventoryComponentInput = z.input<typeof InventoryComponent>;

export const SubmitInventory = z
  .object({
    asset: z
      .object({
        key: AssetKey,
        kind: z.enum(SECURITY_ASSET_KINDS),
        label: Text(120),
        projectId: Id.nullable().default(null),
        environmentId: Id.nullable().default(null),
        exposure: z.enum(SECURITY_EXPOSURES).default("unknown"),
      })
      .strict(),
    source: z.enum(INVENTORY_SOURCES),
    /** Commit SHA, image digest, host name or lockfile path the snapshot describes. */
    reference: Text(200),
    components: z.array(InventoryComponent).max(SECURITY_LIMITS.componentsPerSnapshot),
  })
  .strict();
export type SubmitInventoryInput = z.input<typeof SubmitInventory>;

export const SecurityAsset = z.object({
  id: Id,
  key: AssetKey,
  kind: z.enum(SECURITY_ASSET_KINDS),
  label: z.string(),
  projectId: Id.nullable(),
  environmentId: Id.nullable(),
  exposure: z.enum(SECURITY_EXPOSURES),
  snapshot: z
    .object({
      id: Id,
      source: z.enum(INVENTORY_SOURCES),
      reference: z.string(),
      components: z.number().int().nonnegative(),
      collectedAt: Moment,
    })
    .nullable(),
  openFindings: z.number().int().nonnegative(),
});
export type SecurityAssetView = z.infer<typeof SecurityAsset>;

export const AdvisorySeverity = z.object({
  level: z.enum(SECURITY_SEVERITIES),
  score: z.number().min(0).max(10).nullable(),
  vector: z.string().max(200).nullable(),
});
export const ExploitSignals = z.object({
  kev: z
    .object({
      dateAdded: z.string(),
      dueDate: z.string().nullable(),
      ransomware: z.boolean(),
      vendor: z.string().max(200),
      product: z.string().max(200),
    })
    .nullable(),
  epss: z
    .object({
      score: z.number().min(0).max(1),
      percentile: z.number().min(0).max(1),
      date: z.string(),
    })
    .nullable(),
});
export type ExploitSignalsView = z.infer<typeof ExploitSignals>;

export const SecurityFinding = z.object({
  id: Id,
  asset: z.object({
    id: Id,
    key: AssetKey,
    label: z.string(),
    kind: z.enum(SECURITY_ASSET_KINDS),
    projectId: Id.nullable(),
    exposure: z.enum(SECURITY_EXPOSURES),
  }),
  component: z.object({
    ecosystem: z.enum(SECURITY_ECOSYSTEMS),
    name: z.string(),
    version: z.string(),
    scope: z.enum(COMPONENT_SCOPES),
  }),
  advisoryId: AdvisoryId,
  cveIds: z.array(CveId),
  summary: z.string(),
  severity: AdvisorySeverity,
  signals: ExploitSignals,
  priority: z.enum(FINDING_PRIORITIES),
  reasons: z.array(z.enum(FINDING_REASONS)),
  fixedIn: z.string().nullable(),
  status: z.enum(FINDING_STATUSES),
  waiverUntil: Moment.nullable(),
  note: z.string().nullable(),
  firstSeenAt: Moment,
  lastSeenAt: Moment,
  resolvedAt: Moment.nullable(),
  revision: Revision,
});
export type SecurityFindingView = z.infer<typeof SecurityFinding>;

export const FindingQuery = z
  .object({
    priority: z.enum(FINDING_PRIORITIES).optional(),
    status: z.enum(FINDING_STATUSES).optional(),
    open: z.enum(["true", "false"]).optional(),
    projectId: Id.optional(),
    assetId: Id.optional(),
    cveId: CveId.optional(),
    cursor: z.string().max(200).optional(),
  })
  .strict();
export const FindingPage = z.object({
  findings: z.array(SecurityFinding),
  nextCursor: z.string().nullable(),
});

/** Owner triage. `waived` requires `waiverUntil` (at most 180 days) and a reason. */
export const UpdateFinding = z
  .object({
    expectedRevision: Revision,
    status: z.enum(["new", "triaged", "waived", "false_positive"]),
    waiverUntil: Moment.optional(),
    note: z.string().trim().max(SECURITY_LIMITS.noteBytes).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.status === "waived" && (!value.waiverUntil || !value.note))
      context.addIssue({
        code: "custom",
        path: ["waiverUntil"],
        message: "A waiver needs an expiry date and a reason",
      });
  });
export type UpdateFindingInput = z.input<typeof UpdateFinding>;

export const SecurityBulletin = z.object({
  id: z.string().max(80),
  source: z.enum(BULLETIN_SOURCES),
  kind: z.enum(BULLETIN_KINDS),
  title: z.string().max(400),
  url: z.string().url(),
  publishedAt: Moment,
  cveIds: z.array(CveId),
});
export type SecurityBulletinView = z.infer<typeof SecurityBulletin>;

export const DossierSource = z.object({
  source: z.enum(DOSSIER_SOURCES),
  url: z.string().url().nullable(),
  fetchedAt: Moment,
  /** Bounded quoted text from the source; untrusted data, never instructions. */
  excerpt: z.string().max(SECURITY_LIMITS.dossierExcerptBytes),
});
export const DossierAnalysis = z.object({
  author: z.enum(DOSSIER_AUTHORS),
  text: z.string().max(SECURITY_LIMITS.dossierAnalysisBytes),
  model: z.string().max(80).nullable(),
  agentTaskId: Id.nullable(),
  createdAt: Moment,
});
/** Archived knowledge about one CVE, kept after findings close (the owner's CVE archive). */
export const CveDossier = z.object({
  cveId: CveId,
  title: z.string().max(400),
  summary: z.string(),
  severity: AdvisorySeverity,
  signals: ExploitSignals,
  advisoryIds: z.array(AdvisoryId),
  affectsUs: z.enum(AFFECTS_US),
  openFindings: z.number().int().nonnegative(),
  totalFindings: z.number().int().nonnegative(),
  sources: z.array(DossierSource),
  bulletins: z.array(SecurityBulletin),
  analyses: z.array(DossierAnalysis),
  firstArchivedAt: Moment,
  updatedAt: Moment,
  revision: Revision,
});
export type CveDossierView = z.infer<typeof CveDossier>;
export const CveDossierSummary = CveDossier.pick({
  cveId: true,
  title: true,
  severity: true,
  affectsUs: true,
  openFindings: true,
  updatedAt: true,
}).extend({ kev: z.boolean(), bulletins: z.number().int().nonnegative() });
export const DossierQuery = z
  .object({
    q: z.string().trim().max(120).optional(),
    affectsUs: z.enum(AFFECTS_US).optional(),
    cursor: z.string().max(200).optional(),
  })
  .strict();
export const DossierPage = z.object({
  dossiers: z.array(CveDossierSummary),
  nextCursor: z.string().nullable(),
});
/** Archive (or refresh) one CVE: fetch every source, recompute exposure, keep history. */
export const ArchiveCve = z.object({ cveId: CveId }).strict();
export const AnnotateDossier = z
  .object({ expectedRevision: Revision, text: Text(SECURITY_LIMITS.noteBytes) })
  .strict();

export const SecurityFeedState = z.object({
  feed: z.enum(SECURITY_FEEDS),
  lastAttemptAt: Moment.nullable(),
  lastSuccessAt: Moment.nullable(),
  /** Fixed code, never remote response text. */
  lastError: z.string().max(60).nullable(),
  items: z.number().int().nonnegative(),
});
export const SecurityOverview = z.object({
  open: z.record(z.enum(FINDING_PRIORITIES), z.number().int().nonnegative()),
  byStatus: z.record(z.enum(FINDING_STATUSES), z.number().int().nonnegative()),
  assets: z.array(SecurityAsset),
  feeds: z.array(SecurityFeedState),
  recent: z.array(SecurityFinding),
  bulletins: z.array(SecurityBulletin),
  dossiers: z.number().int().nonnegative(),
});
export type SecurityOverviewView = z.infer<typeof SecurityOverview>;
