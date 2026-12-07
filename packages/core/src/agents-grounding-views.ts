import type {
  CveDossierView,
  SecurityBulletinView,
  SecurityFindingView,
  Watch,
} from "@godseye/contracts";
import { clip } from "./agents-grounding-pack.js";

/** Bounded, deterministic item views placed in a context pack (no free-form remote blobs). */
export function findingItem(finding: SecurityFindingView) {
  return {
    id: finding.id,
    priority: finding.priority,
    status: finding.status,
    advisoryId: finding.advisoryId,
    cveIds: finding.cveIds.slice(0, 5),
    summary: clip(finding.summary, 240),
    severity: finding.severity.level,
    kev: finding.signals.kev !== null,
    epss: finding.signals.epss?.score ?? null,
    asset: {
      label: clip(finding.asset.label, 80),
      kind: finding.asset.kind,
      exposure: finding.asset.exposure,
      projectId: finding.asset.projectId,
    },
    component: {
      ecosystem: finding.component.ecosystem,
      name: clip(finding.component.name, 120),
      version: clip(finding.component.version, 64),
      scope: finding.component.scope,
    },
    fixedIn: finding.fixedIn === null ? null : clip(finding.fixedIn, 64),
  };
}

export function bulletinItem(bulletin: SecurityBulletinView) {
  return {
    id: clip(bulletin.id, 80),
    source: bulletin.source,
    kind: bulletin.kind,
    title: clip(bulletin.title, 200),
    publishedAt: bulletin.publishedAt,
    cveIds: bulletin.cveIds.slice(0, 5),
  };
}

export function dossierItem(dossier: CveDossierView) {
  const kev = dossier.signals.kev;
  return {
    cveId: dossier.cveId,
    title: clip(dossier.title, 200),
    summary: clip(dossier.summary, 400),
    severity: {
      level: dossier.severity.level,
      score: dossier.severity.score,
    },
    kev: kev ? { dateAdded: kev.dateAdded, ransomware: kev.ransomware } : null,
    epss: dossier.signals.epss
      ? { score: dossier.signals.epss.score, percentile: dossier.signals.epss.percentile }
      : null,
    affectsUs: dossier.affectsUs,
    openFindings: dossier.openFindings,
    advisoryIds: dossier.advisoryIds.slice(0, 5),
    bulletins: dossier.bulletins.slice(0, 3).map((b) => ({
      id: clip(b.id, 80),
      title: clip(b.title, 160),
    })),
  };
}

export function absentDossierItem(cveId: string) {
  return { cveId, archive: "absent de l'archive" };
}

export function watchItem(watch: Watch) {
  const run = watch.lastRun;
  return {
    name: clip(watch.name, 80),
    kind: watch.kind,
    enabled: watch.enabled,
    projectId: watch.projectId,
    lastRun: run
      ? {
          state: run.state,
          finishedAt: run.finishedAt,
          summary: run.summary === null ? null : clip(run.summary, 240),
          error: run.error,
        }
      : null,
  };
}
