import {
  AGENT_DEFAULTS,
  type CveDossierView,
  SECURITY_LIMITS,
  type SecurityFindingView,
} from "@godseye/contracts";
import {
  type ContextPack,
  clip,
  composeGroundedInput,
  fitBlock,
  GROUNDING_CLOSE,
  GROUNDING_OPEN,
  groundingOverhead,
} from "./agents-grounding-pack.js";
import { dossierItem, findingItem } from "./agents-grounding-views.js";

const TRIAGE_INSTRUCTIONS = [
  "Tâche : note de triage Sentinelle pour les vulnérabilités ci-dessous, en français.",
  "Structure : 1) De quoi s'agit-il (avec les identifiants CVE / avis / vulnérabilité cités).",
  "2) Atteignabilité : « Avis (non vérifié) » avec un niveau de confiance (faible, moyenne, élevée).",
  "3) Urgence, sans modifier la priorité calculée. 4) Correctif recommandé (version fixedIn).",
  "Utilise uniquement le contexte fourni ; s'il manque une donnée, dis-le.",
  "Ne prétends jamais avoir exécuté, déployé ou corrigé quoi que ce soit : texte uniquement.",
].join("\n");

/**
 * Bounded model input for one Sentinelle triage task (watch engine). The findings and dossier
 * are quoted as untrusted data; output fits the per-turn input bound.
 */
export function buildTriagePrompt(
  findings: SecurityFindingView | readonly SecurityFindingView[],
  dossier: CveDossierView | null,
): string {
  const list = (Array.isArray(findings) ? findings : [findings]) as SecurityFindingView[];
  const ordered = [...list].sort(
    (a, b) => a.priority.localeCompare(b.priority) || a.id.localeCompare(b.id),
  );
  const cves = [...new Set(ordered.flatMap((f) => f.cveIds))].slice(0, 5);
  const pack: ContextPack = {
    mode: "security",
    query: { cves, packages: [...new Set(ordered.map((f) => clip(f.component.name, 120)))] },
    sections: [
      { key: "cveDossiers", counts: "cves", items: dossier ? [dossierItem(dossier)] : [] },
      { key: "findings", counts: "findings", items: ordered.slice(0, 20).map(findingItem) },
    ],
    unavailable: [],
  };
  const budget = AGENT_DEFAULTS.maxInputBytes - groundingOverhead(TRIAGE_INSTRUCTIONS);
  const fitted = fitBlock(pack, budget);
  if (!fitted) return TRIAGE_INSTRUCTIONS;
  return composeGroundedInput(TRIAGE_INSTRUCTIONS, fitted.block);
}

/**
 * Normalize a model triage answer before storing it as a dossier analysis: LF newlines, no
 * control characters or grounding delimiters, an unwrapped outer fence, at most 32 KiB.
 * Returns null when nothing usable remains.
 */
export function extractAnalysis(output: string | null | undefined): string | null {
  if (typeof output !== "string") return null;
  let text = output
    .replace(/\r\n?/g, "\n")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control characters deliberately.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  // Removal can splice a new delimiter together, so repeat until stable.
  while (text.includes(GROUNDING_OPEN) || text.includes(GROUNDING_CLOSE))
    text = text.split(GROUNDING_OPEN).join("").split(GROUNDING_CLOSE).join("");
  text = text.trim();
  const fenced = /^```[a-z]*\n([\s\S]*)\n```$/.exec(text);
  if (fenced?.[1] !== undefined) text = fenced[1].trim();
  if (!text) return null;
  return clip(text, SECURITY_LIMITS.dossierAnalysisBytes);
}
