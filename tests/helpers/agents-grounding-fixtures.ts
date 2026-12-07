import { randomUUID } from "node:crypto";
import type {
  CveDossierView,
  SecurityBulletinView,
  SecurityFindingView,
  Watch,
} from "@godseye/contracts";
import type { GroundingSources } from "@godseye/core";

const at = "2026-12-01T10:00:00.000Z";

export function finding(change: Partial<SecurityFindingView> = {}): SecurityFindingView {
  return {
    id: randomUUID(),
    asset: {
      id: randomUUID(),
      key: "image:registry/app@sha256",
      label: "app image",
      kind: "image",
      projectId: null,
      exposure: "public",
    },
    component: { ecosystem: "npm", name: "lodash", version: "4.17.20", scope: "runtime" },
    advisoryId: "GHSA-aaaa-bbbb-cccc",
    cveIds: ["CVE-2026-1234"],
    summary: "Prototype pollution in lodash",
    severity: { level: "high", score: 7.5, vector: null },
    signals: { kev: null, epss: { score: 0.2, percentile: 0.9, date: "2026-12-01" } },
    priority: "P2",
    reasons: ["severity-high"],
    fixedIn: "4.17.21",
    status: "new",
    waiverUntil: null,
    note: null,
    firstSeenAt: at,
    lastSeenAt: at,
    resolvedAt: null,
    revision: 1,
    ...change,
  };
}

export function bulletin(
  id: string,
  title = "Vulnérabilité dans un produit",
): SecurityBulletinView {
  return {
    id,
    source: "cert-fr",
    kind: "avis",
    title,
    url: "https://cert.ssi.gouv.fr/avis/example/",
    publishedAt: at,
    cveIds: ["CVE-2026-1234"],
  };
}

export function dossier(cveId: string, change: Partial<CveDossierView> = {}): CveDossierView {
  return {
    cveId,
    title: `Dossier ${cveId}`,
    summary: "Remote code execution in a parser.",
    severity: { level: "critical", score: 9.8, vector: null },
    signals: {
      kev: {
        dateAdded: "2026-11-30",
        dueDate: null,
        ransomware: false,
        vendor: "Vendor",
        product: "Product",
      },
      epss: { score: 0.7, percentile: 0.99, date: "2026-12-01" },
    },
    advisoryIds: ["GHSA-aaaa-bbbb-cccc"],
    affectsUs: "yes",
    openFindings: 1,
    totalFindings: 1,
    sources: [],
    bulletins: [bulletin("CERTFR-2026-AVI-0001")],
    analyses: [],
    firstArchivedAt: at,
    updatedAt: at,
    revision: 1,
    ...change,
  };
}

export function watch(name: string, summary: string | null = "2 nouveaux avis"): Watch {
  const id = randomUUID();
  return {
    id,
    key: name.toLowerCase(),
    kind: "advisory-sync",
    executor: "deterministic",
    builtin: true,
    name,
    description: "",
    enabled: true,
    schedule: "0 * * * *",
    projectId: null,
    profileId: null,
    config: null,
    budget: { perRunMicros: 0, monthlyMicros: 0 },
    notify: { onDelta: true, minimumPriority: "P1" },
    spentMicros30d: 0,
    nextRunAt: null,
    lastRun: summary
      ? {
          id: randomUUID(),
          watchId: id,
          watchRevision: 1,
          trigger: "schedule",
          state: "succeeded",
          queuedAt: at,
          startedAt: at,
          finishedAt: at,
          summary,
          delta: null,
          costMicros: null,
          agentTaskId: null,
          error: null,
          notified: false,
        }
      : null,
    revision: 1,
    createdAt: at,
    updatedAt: at,
  };
}

/** In-memory read-only knowledge; `calls` records every lookup for assertions. */
export function fakeSources(data: {
  findings?: SecurityFindingView[];
  dossiers?: CveDossierView[];
  bulletins?: SecurityBulletinView[];
  watches?: Watch[];
}): GroundingSources & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    security: {
      async findingsSystem(filter) {
        calls.push(`findings:${filter.cveId ?? "*"}`);
        return (data.findings ?? [])
          .filter((f) => !filter.cveId || f.cveIds.includes(filter.cveId))
          .slice(0, filter.limit);
      },
      async dossierSystem(cveId) {
        calls.push(`dossier:${cveId}`);
        return (data.dossiers ?? []).find((d) => d.cveId === cveId) ?? null;
      },
      async bulletinsSystem(limit) {
        calls.push("bulletins");
        return (data.bulletins ?? []).slice(0, limit);
      },
    },
    watches: {
      async watchesSystem() {
        calls.push("watches");
        return data.watches ?? [];
      },
    },
  };
}
