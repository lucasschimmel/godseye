import type {
  FindingPriority,
  FindingStatus,
  SecurityFeed,
  SecuritySeverity,
  WatchKind,
  WatchRunState,
} from "@godseye/contracts";

/** French wording for the watch and security planes; codes stay fixed server-side. */
export const WATCH_KIND_LABELS: Record<WatchKind, string> = {
  "advisory-sync": "Synchronisation des avis",
  "cert-fr-bulletins": "Bulletins CERT-FR",
  "inventory-refresh": "Actualisation de l’inventaire",
  "vulnerability-match": "Rapprochement des vulnérabilités",
  "cve-triage": "Tri des CVE",
  "dependency-freshness": "Fraîcheur des dépendances",
  "platform-releases": "Versions de la plateforme",
  "custom-research": "Veille personnalisée",
};
export const WATCH_RUN_STATE_LABELS: Record<WatchRunState, string> = {
  queued: "En file",
  running: "En cours",
  succeeded: "Terminée",
  failed: "Échec",
  skipped: "Ignorée",
  cancelled: "Annulée",
};
export const WATCH_ERROR_LABELS: Record<string, string> = {
  PAUSED: "Agents en pause : exécution non admise.",
  BUDGET_EXHAUSTED: "Budget mensuel épuisé.",
  FEED_UNAVAILABLE: "Source indisponible.",
  FEED_INVALID: "Réponse de la source invalide.",
  AGENT_UNAVAILABLE: "Runtime Hermès indisponible.",
  AGENT_FAILED: "L’agent n’a pas terminé sa tâche.",
  SOURCE_BLOCKED: "Source refusée par la politique de sortie.",
  TIMED_OUT: "Délai dépassé.",
  INTERNAL: "Erreur interne.",
};
export const WATCH_TRIGGER_LABELS = {
  schedule: "Planifiée",
  manual: "Manuelle",
  event: "Sur événement",
} as const;

export const PRIORITY_LABELS: Record<FindingPriority, string> = {
  P1: "P1 · immédiat",
  P2: "P2 · sous 7 jours",
  P3: "P3 · sous 30 jours",
  P4: "P4 · à surveiller",
};
export const FINDING_STATUS_LABELS: Record<FindingStatus, string> = {
  new: "Nouveau",
  triaged: "Trié",
  fix_proposed: "Correctif proposé",
  fixed: "Corrigé",
  waived: "Risque accepté",
  false_positive: "Faux positif",
};
export const OPEN_STATUSES: readonly FindingStatus[] = ["new", "triaged", "fix_proposed"];
export const FINDING_REASON_LABELS: Record<string, string> = {
  "severity-critical": "Gravité critique (CVSS ≥ 9)",
  "severity-high": "Gravité élevée",
  "severity-medium": "Gravité moyenne",
  "severity-low": "Gravité faible",
  "severity-unknown": "Gravité non publiée",
  kev: "Exploitée activement (catalogue CISA KEV)",
  "kev-ransomware": "Utilisée par des rançongiciels",
  "epss-high": "Probabilité d’exploitation élevée (EPSS)",
  exposed: "Actif exposé publiquement",
  "development-only": "Dépendance de développement uniquement",
  "fix-available": "Un correctif est disponible",
  "range-unverified": "Plage de versions non vérifiée localement",
};
export const SEVERITY_LABELS: Record<SecuritySeverity, string> = {
  critical: "Critique",
  high: "Élevée",
  medium: "Moyenne",
  low: "Faible",
  unknown: "Inconnue",
};
export const EXPOSURE_LABELS = {
  public: "Public",
  private: "Privé",
  unknown: "Exposition inconnue",
} as const;
export const ASSET_KIND_LABELS = {
  image: "Image",
  repository: "Dépôt",
  platform: "Plateforme",
  service: "Service",
  host: "Hôte",
} as const;
export const FEED_LABELS: Record<SecurityFeed, string> = {
  osv: "OSV",
  "cisa-kev": "CISA KEV",
  epss: "EPSS",
  nvd: "NVD",
  "cert-fr": "CERT-FR",
};
export const FEED_ERROR_LABELS: Record<string, string> = {
  FEED_UNAVAILABLE: "Source injoignable",
  FEED_INVALID: "Réponse invalide",
  TIMED_OUT: "Délai dépassé",
  SOURCE_BLOCKED: "Refusée par la politique de sortie",
  RATE_LIMITED: "Limite de requêtes atteinte",
};
export const DOSSIER_SOURCE_LABELS = {
  osv: "OSV",
  nvd: "NVD",
  "cisa-kev": "CISA KEV",
  epss: "EPSS",
  "cert-fr": "CERT-FR",
  ghsa: "GitHub Advisory",
  owner: "Propriétaire",
} as const;
export const DOSSIER_AUTHOR_LABELS = {
  deterministic: "Déterministe",
  hermes: "Hermès",
  owner: "Propriétaire",
} as const;
export const AFFECTS_US_LABELS = { yes: "Oui", no: "Non", unknown: "Inconnu" } as const;

export function feedErrorLabel(code: string | null): string {
  if (!code) return "Aucune erreur";
  return FEED_ERROR_LABELS[code] ?? WATCH_ERROR_LABELS[code] ?? "Erreur de synchronisation";
}
export function reasonLabel(code: string): string {
  return FINDING_REASON_LABELS[code] ?? "Motif non documenté";
}
