import type { CveDossierView, DossierSource, SecuritySeverity } from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { type AdvisoryRow, combineSignals, OPEN_STATUSES, signalsFor } from "./security-data.js";
import {
  advisoriesForCve,
  appendEntry,
  bulletinsForCve,
  dossierView,
  findingsForCve,
  hasInventory,
} from "./security-dossier-data.js";
import { KEV_CATALOG_URL } from "./security-mirror.js";

type Severity = AdvisoryRow["severity"];
type NvdSource = z.infer<typeof DossierSource>;
type Findings = Awaited<ReturnType<typeof findingsForCve>>;
type Bulletins = Awaited<ReturnType<typeof bulletinsForCve>>;

const RANK: Record<SecuritySeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  unknown: 0,
};
const LEVEL_FR: Record<SecuritySeverity, string> = {
  critical: "critique",
  high: "élevée",
  medium: "moyenne",
  low: "faible",
  unknown: "inconnue",
};

function strongest(advisories: readonly AdvisoryRow[]): Severity {
  let best: Severity = { level: "unknown", score: null, vector: null };
  for (const { severity } of advisories) {
    const better =
      RANK[severity.level] > RANK[best.level] ||
      (RANK[severity.level] === RANK[best.level] && (severity.score ?? -1) > (best.score ?? -1));
    if (better) best = severity;
  }
  return best;
}

function sourceEntries(cveId: string, advisories: readonly AdvisoryRow[], bulletins: Bulletins) {
  const out: { source: string; url: string | null; text: string }[] = [];
  for (const kind of ["osv", "ghsa"] as const) {
    const own = advisories.filter((a) => (kind === "ghsa") === a.id.startsWith("GHSA-"));
    if (own.length === 0) continue;
    out.push({
      source: kind,
      url:
        own.length === 1
          ? kind === "ghsa"
            ? `https://github.com/advisories/${own[0]?.id}`
            : `https://osv.dev/vulnerability/${own[0]?.id}`
          : null,
      text: own.map((a) => `[${a.id}] ${a.summary}\n${a.details}`.trim()).join("\n\n"),
    });
  }
  const certFr = bulletins.filter((b) => b.source === "cert-fr");
  if (certFr.length > 0)
    out.push({
      source: "cert-fr",
      url: certFr.length === 1 ? (certFr[0]?.url ?? null) : null,
      text: certFr.map((b) => `${b.id} : ${b.title}`).join("\n"),
    });
  return out.map((entry) => ({ ...entry, cveId }));
}

function signalEntries(cveId: string, signals: ReturnType<typeof combineSignals>) {
  const out: { source: string; url: string | null; text: string }[] = [];
  if (signals.kev)
    out.push({
      source: "cisa-kev",
      url: KEV_CATALOG_URL,
      text: `${signals.kev.vendor} ${signals.kev.product} : ajoutée le ${signals.kev.dateAdded}, échéance ${signals.kev.dueDate ?? "non précisée"}, rançongiciel : ${signals.kev.ransomware ? "oui" : "non"}`,
    });
  if (signals.epss)
    out.push({
      source: "epss",
      url: `https://api.first.org/data/v1/epss?cve=${cveId}`,
      text: `EPSS ${signals.epss.score.toFixed(5)} (percentile ${signals.epss.percentile.toFixed(5)}) au ${signals.epss.date}`,
    });
  return out.map((entry) => ({ ...entry, cveId }));
}

/** Deterministic French analysis, free of timestamps so an unchanged state appends nothing. */
export function deterministicAnalysis(input: {
  severity: Severity;
  signals: ReturnType<typeof combineSignals>;
  findings: Findings;
  inventory: boolean;
  bulletins: Bulletins;
}): string {
  const { severity, signals } = input;
  const lines = [
    `Gravité : ${LEVEL_FR[severity.level]}${severity.score !== null ? ` (CVSS ${severity.score.toFixed(1)})` : ""}.`,
  ];
  const kev = signals.kev
    ? `exploitée activement (catalogue CISA KEV depuis le ${signals.kev.dateAdded}${signals.kev.ransomware ? ", utilisée par des rançongiciels" : ""})`
    : "absente du catalogue CISA KEV";
  const epss = signals.epss
    ? `EPSS ${(signals.epss.score * 100).toFixed(1)} % (percentile ${(signals.epss.percentile * 100).toFixed(0)})`
    : "EPSS inconnu";
  lines.push(`Exploitation : ${kev} ; ${epss}.`);
  if (input.findings.length > 0) {
    lines.push("Actifs concernés :");
    for (const { finding, asset } of input.findings.slice(0, 50)) {
      const fix = finding.fixedIn ? `corrigé en ${finding.fixedIn}` : "pas de correctif connu";
      const state = OPEN_STATUSES.includes(finding.status) ? "ouvert" : finding.status;
      lines.push(
        `- ${asset.label} : ${finding.component} ${finding.version}, ${fix} (${state}, ${finding.priority})`,
      );
    }
    if (input.findings.length > 50) lines.push(`- ... et ${input.findings.length - 50} autres`);
  } else {
    lines.push(
      input.inventory
        ? "Actifs concernés : aucun composant inventorié ne correspond."
        : "Actifs concernés : inconnu (aucun inventaire).",
    );
  }
  const certFr = input.bulletins.filter((b) => b.source === "cert-fr");
  lines.push(
    certFr.length > 0
      ? `Bulletins CERT-FR : ${certFr.map((b) => b.id).join(", ")}.`
      : "Bulletins CERT-FR : aucun.",
  );
  return lines.join("\n");
}

/**
 * Creates or refreshes one CVE dossier from stored knowledge (plus an NVD source fetched by the
 * caller). Source and analysis history is append-only; an entry is appended only when its text
 * changed since the latest entry of the same source. The revision moves only on a change.
 */
export async function refreshDossier(
  db: DatabaseAccess,
  cveId: string,
  nvd: NvdSource | null,
  now: Date,
): Promise<CveDossierView> {
  const advisories = await advisoriesForCve(db, cveId);
  const bulletins = await bulletinsForCve(db, cveId);
  const signals = combineSignals([cveId], await signalsFor(db, [cveId]));
  const findings = await findingsForCve(
    db,
    advisories.map((a) => a.id),
  );
  const inventory = await hasInventory(db);
  const severity = strongest(advisories);
  const described = advisories.find((a) => a.summary || a.details);
  const fields = {
    title: (described?.summary || nvd?.excerpt.split("\n")[0] || cveId).slice(0, 400),
    summary: (described?.details || described?.summary || nvd?.excerpt || "").slice(0, 8192),
    severity,
    advisoryIds: advisories.map((a) => a.id),
    affectsUs: (findings.length > 0 ? "yes" : inventory ? "no" : "unknown") as
      | "yes"
      | "no"
      | "unknown",
  };
  const d = schema.securityDossiers;
  const [existing] = await db.select().from(d).where(eq(d.cveId, cveId));
  if (!existing)
    await db
      .insert(d)
      .values({ cveId, ...fields, firstArchivedAt: now, updatedAt: now, revision: 1 });
  let changed =
    !!existing &&
    JSON.stringify([
      existing.title,
      existing.summary,
      existing.severity,
      existing.advisoryIds,
      existing.affectsUs,
    ]) !==
      JSON.stringify([
        fields.title,
        fields.summary,
        fields.severity,
        fields.advisoryIds,
        fields.affectsUs,
      ]);
  const sources = [
    ...sourceEntries(cveId, advisories, bulletins),
    ...signalEntries(cveId, signals),
  ];
  if (nvd) sources.push({ cveId, source: "nvd", url: nvd.url, text: nvd.excerpt });
  for (const source of sources)
    changed = (await appendEntry(db, { ...source, kind: "source" }, now, true)) || changed;
  const analysis = deterministicAnalysis({ severity, signals, findings, inventory, bulletins });
  const entry = {
    cveId,
    kind: "analysis" as const,
    source: "deterministic",
    url: null,
    text: analysis,
  };
  changed = (await appendEntry(db, entry, now, true)) || changed;
  if (existing && changed)
    await db
      .update(d)
      .set({ ...fields, updatedAt: now, revision: existing.revision + 1 })
      .where(eq(d.cveId, cveId));
  const view = await dossierView(db, cveId);
  if (!view) throw new Error("Dossier vanished during refresh");
  return view;
}
