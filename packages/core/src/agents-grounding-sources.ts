import {
  FINDING_PRIORITIES,
  type SecurityBulletinView,
  type SecurityFindingView,
  type Watch,
} from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { asc, desc, inArray, ne } from "drizzle-orm";
import {
  type ContextPack,
  clip,
  GROUNDING_UNAVAILABLE,
  type GroundingSource,
  type PackSection,
} from "./agents-grounding-pack.js";
import {
  absentDossierItem,
  bulletinItem,
  dossierItem,
  findingItem,
  watchItem,
} from "./agents-grounding-views.js";
import type { SecurityKnowledge } from "./security-ports.js";

/** Read-only knowledge used by Hermes grounding; every member is optional and may be absent. */
export interface GroundingSecuritySource
  extends Pick<SecurityKnowledge, "findingsSystem" | "dossierSystem"> {
  /** Latest bulletins (CERT-FR, CISA), newest first. */
  bulletinsSystem?(limit: number): Promise<SecurityBulletinView[]>;
}
export interface GroundingWatchSource {
  /** Every watch with its last run, read-only. */
  watchesSystem(): Promise<Watch[]>;
}
export interface GroundingSources {
  security?: GroundingSecuritySource;
  watches?: GroundingWatchSource;
}

export const GROUNDING_BOUNDS = {
  cves: 5,
  packages: 10,
  findingsPerQuery: 10,
  scanFindings: 200,
  topFindings: 10,
  bulletins: 5,
  projects: 30,
  environments: 6,
  incidents: 10,
  deployScan: 200,
  watches: 20,
} as const;

/**
 * A failing optional source degrades to "données indisponibles" in the pack instead of failing
 * the owner's turn; the failure is recorded in `unavailable` and is visible in the console.
 */
async function optional<T>(
  read: (() => Promise<T>) | null,
  source: GroundingSource,
  unavailable: Set<GroundingSource>,
): Promise<T | null> {
  if (!read) {
    unavailable.add(source);
    return null;
  }
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    unavailable.add(source);
    return null;
  }
}

export function mentionedCves(message: string): string[] {
  const found = (message.match(/CVE-\d{4}-\d{4,7}/gi) ?? []).map((id) => id.toUpperCase());
  return [...new Set(found)].slice(0, GROUNDING_BOUNDS.cves);
}
function tokens(message: string): Set<string> {
  return new Set(
    (message.toLowerCase().match(/[@a-z0-9][a-z0-9._/@+-]{1,213}/g) ?? []).map((t) =>
      t.replace(/[.,;:]+$/, ""),
    ),
  );
}
const byPriority = (a: SecurityFindingView, b: SecurityFindingView) =>
  a.priority.localeCompare(b.priority) || a.id.localeCompare(b.id);

/** Mentioned CVEs: dossier (or explicit absence) plus their open findings. */
async function cveSections(
  security: GroundingSecuritySource,
  cves: string[],
): Promise<{ dossiers: unknown[]; findings: unknown[] }> {
  const dossiers: unknown[] = [];
  const findings: unknown[] = [];
  for (const cveId of cves) {
    const dossier = await security.dossierSystem(cveId);
    dossiers.push(dossier ? dossierItem(dossier) : absentDossierItem(cveId));
    const open = await security.findingsSystem({
      open: true,
      cveId,
      limit: GROUNDING_BOUNDS.findingsPerQuery,
    });
    findings.push(...open.sort(byPriority).map(findingItem));
  }
  return { dossiers, findings };
}

interface SecurityData {
  dossiers: unknown[];
  cveFindings: unknown[];
  packageFindings: SecurityFindingView[];
  topFindings: SecurityFindingView[];
}
async function securityData(
  security: GroundingSecuritySource,
  cves: string[],
  message: string,
): Promise<SecurityData> {
  const { dossiers, findings } = await cveSections(security, cves);
  const open = await security.findingsSystem({
    open: true,
    limit: GROUNDING_BOUNDS.scanFindings,
  });
  const words = tokens(message);
  const packageFindings = open
    .filter((f) => words.has(f.component.name.toLowerCase()))
    .sort(byPriority);
  const fallback = cves.length === 0 && packageFindings.length === 0;
  const topFindings = fallback
    ? open
        .filter((f) => f.priority === "P1" || f.priority === "P2")
        .sort(byPriority)
        .slice(0, GROUNDING_BOUNDS.topFindings)
    : [];
  return { dossiers, cveFindings: findings, packageFindings, topFindings };
}

/** Security pack: mentioned CVEs, then mentioned packages, otherwise top P1/P2 and bulletins. */
export async function securityPack(
  sources: GroundingSources,
  message: string,
): Promise<ContextPack> {
  const unavailable = new Set<GroundingSource>();
  const security = sources.security;
  const cves = mentionedCves(message);
  const data = await optional(
    security ? () => securityData(security, cves, message) : null,
    "security",
    unavailable,
  );
  const down = data === null;
  const packages = [...new Set((data?.packageFindings ?? []).map((f) => f.component.name))];
  // Bulletins are the fallback when nothing specific was asked (or security data is down).
  const fallback = cves.length === 0 && packages.length === 0;
  const bulletinsSystem = security?.bulletinsSystem?.bind(security);
  const bulletins = fallback
    ? await optional(
        bulletinsSystem ? () => bulletinsSystem(GROUNDING_BOUNDS.bulletins) : null,
        "bulletins",
        unavailable,
      )
    : [];
  const sections: PackSection[] = [
    { key: "cveDossiers", counts: "cves", items: data?.dossiers ?? [], unavailable: down },
    { key: "cveFindings", counts: "findings", items: data?.cveFindings ?? [], unavailable: down },
    {
      key: "packageFindings",
      counts: "findings",
      items: (data?.packageFindings ?? [])
        .slice(0, GROUNDING_BOUNDS.findingsPerQuery)
        .map(findingItem),
      unavailable: down,
    },
    {
      key: "topFindings",
      counts: "findings",
      items: (data?.topFindings ?? []).map(findingItem),
      unavailable: down,
    },
    {
      key: "latestBulletins",
      counts: "bulletins",
      items: (bulletins ?? []).slice(0, GROUNDING_BOUNDS.bulletins).map(bulletinItem),
      unavailable: bulletins === null,
    },
  ];
  return {
    mode: "security",
    query: { cves, packages: packages.slice(0, GROUNDING_BOUNDS.packages) },
    sections,
    unavailable: [...unavailable],
  };
}

async function latestDeploys(tx: DatabaseAccess, environmentIds: Set<string>) {
  const runs = await tx
    .select()
    .from(schema.deliveryRuns)
    .orderBy(desc(schema.deliveryRuns.updatedAt), asc(schema.deliveryRuns.id))
    .limit(GROUNDING_BOUNDS.deployScan);
  const latest = new Map<string, (typeof runs)[number]>();
  for (const run of runs)
    if (environmentIds.has(run.environmentId) && !latest.has(run.environmentId))
      latest.set(run.environmentId, run);
  return latest;
}

function findingCounts(findings: SecurityFindingView[] | null) {
  if (!findings) return null;
  const counts = new Map<string, Record<string, number>>();
  for (const finding of findings) {
    const key = finding.asset.projectId ?? "platform";
    const entry = counts.get(key) ?? Object.fromEntries(FINDING_PRIORITIES.map((p) => [p, 0]));
    entry[finding.priority] = (entry[finding.priority] ?? 0) + 1;
    counts.set(key, entry);
  }
  return counts;
}

async function platformRows(tx: DatabaseAccess) {
  const projects = await tx
    .select()
    .from(schema.projects)
    .orderBy(asc(schema.projects.name), asc(schema.projects.id))
    .limit(GROUNDING_BOUNDS.projects);
  const ids = projects.map((p) => p.id);
  const environments = ids.length
    ? await tx
        .select()
        .from(schema.environments)
        .where(inArray(schema.environments.projectId, ids))
        .orderBy(asc(schema.environments.name), asc(schema.environments.id))
    : [];
  const incidents = await tx
    .select()
    .from(schema.incidents)
    .where(ne(schema.incidents.state, "resolved"))
    .orderBy(desc(schema.incidents.lastRaisedAt), asc(schema.incidents.id));
  const deploys = await latestDeploys(tx, new Set(environments.map((e) => e.id)));
  return { projects, environments, incidents, deploys };
}
type PlatformRows = Awaited<ReturnType<typeof platformRows>>;

function projectItems(rows: PlatformRows, counts: ReturnType<typeof findingCounts>) {
  return rows.projects.map((project) => ({
    id: project.id,
    name: clip(project.name, 80),
    slug: project.slug,
    status: project.status,
    environments: rows.environments
      .filter((e) => e.projectId === project.id)
      .slice(0, GROUNDING_BOUNDS.environments)
      .map((e) => ({ id: e.id, name: clip(e.name, 64), kind: e.kind })),
    openIncidents: rows.incidents.filter((i) => i.projectId === project.id).length,
    openFindings: counts ? (counts.get(project.id) ?? {}) : GROUNDING_UNAVAILABLE,
  }));
}

function operationItems(rows: PlatformRows) {
  const environmentName = new Map(rows.environments.map((e) => [e.id, e.name]));
  return {
    incidents: rows.incidents.slice(0, GROUNDING_BOUNDS.incidents).map((i) => ({
      id: i.id,
      kind: i.kind,
      severity: i.severity,
      state: i.state,
      projectId: i.projectId,
      summary: clip(i.summary, 240),
      lastRaisedAt: i.lastRaisedAt.toISOString(),
    })),
    deploys: [...rows.deploys.values()].map((run) => ({
      projectId: run.projectId,
      environment: clip(environmentName.get(run.environmentId) ?? run.environmentId, 64),
      intent: run.intent,
      state: run.state,
      updatedAt: run.updatedAt.toISOString(),
    })),
  };
}

/** Platform pack: projects, open incidents, finding counts, latest deliveries, watches. */
export async function platformPack(
  tx: DatabaseAccess,
  sources: GroundingSources,
): Promise<ContextPack> {
  const unavailable = new Set<GroundingSource>();
  const rows = await platformRows(tx);
  const security = sources.security;
  const open = await optional(
    security
      ? () => security.findingsSystem({ open: true, limit: GROUNDING_BOUNDS.scanFindings })
      : null,
    "security",
    unavailable,
  );
  const counts = findingCounts(open);
  const watchSource = sources.watches;
  const watches = await optional(
    watchSource ? () => watchSource.watchesSystem() : null,
    "watches",
    unavailable,
  );
  const { incidents, deploys } = operationItems(rows);
  const platformCounts = counts?.get("platform");
  const sections: PackSection[] = [
    { key: "projects", counts: "projects", items: projectItems(rows, counts) },
    { key: "openIncidents", counts: "incidents", items: incidents },
    {
      key: "platformFindings",
      counts: null,
      items: platformCounts ? [platformCounts] : [],
      unavailable: !counts,
    },
    { key: "latestDeploys", counts: "deploys", items: deploys },
    {
      key: "watches",
      counts: "watches",
      items: (watches ?? [])
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
        .slice(0, GROUNDING_BOUNDS.watches)
        .map(watchItem),
      unavailable: watches === null,
    },
  ];
  return { mode: "platform", sections, unavailable: [...unavailable] };
}
