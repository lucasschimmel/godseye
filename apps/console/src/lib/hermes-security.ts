import {
  FINDING_PRIORITIES,
  FINDING_STATUSES,
  type FindingPriority,
  type FindingStatus,
  SECURITY_LIMITS,
  type SecurityFindingView,
} from "@godseye/contracts";

const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CVE = /^CVE-\d{4}-\d{4,7}$/;

/** Owner-chosen filters of the findings board. KEV and "actionable" are applied client-side. */
export interface FindingFilters {
  priority?: FindingPriority;
  status?: FindingStatus | "open";
  projectId?: string;
  kevOnly: boolean;
  actionable: boolean;
}
export const DEFAULT_FILTERS: FindingFilters = {
  status: "open",
  kevOnly: false,
  actionable: false,
};

/** Query string for GET /security/findings (server-side filters only). */
export function findingQuery(filters: FindingFilters, cursor?: string): string {
  const parameters = new URLSearchParams();
  if (filters.priority) parameters.set("priority", filters.priority);
  if (filters.status === "open") parameters.set("open", "true");
  else if (filters.status) parameters.set("status", filters.status);
  if (filters.projectId && UUID.test(filters.projectId))
    parameters.set("projectId", filters.projectId);
  if (cursor) parameters.set("cursor", cursor);
  const text = parameters.toString();
  return text ? `?${text}` : "";
}

/** A finding the owner can act on now: still open and a fixed version exists. */
export function isActionable(finding: SecurityFindingView): boolean {
  return ["new", "triaged", "fix_proposed"].includes(finding.status) && finding.fixedIn !== null;
}

export function matchesClientFilters(finding: SecurityFindingView, filters: FindingFilters) {
  if (filters.kevOnly && !finding.signals.kev) return false;
  if (filters.actionable && !isActionable(finding)) return false;
  return true;
}

export function parsePriority(value: string): FindingPriority | undefined {
  return (FINDING_PRIORITIES as readonly string[]).includes(value)
    ? (value as FindingPriority)
    : undefined;
}
export function parseStatus(value: string): FindingStatus | "open" | undefined {
  if (value === "open") return "open";
  return (FINDING_STATUSES as readonly string[]).includes(value)
    ? (value as FindingStatus)
    : undefined;
}

function dateOnly(moment: number) {
  return new Date(moment).toISOString().slice(0, 10);
}

/** Bounds of the waiver date input: tomorrow to today + 180 days (UTC calendar dates). */
export function waiverBounds(now: number = Date.now()) {
  return { min: dateOnly(now + DAY), max: dateOnly(now + SECURITY_LIMITS.waiverMaxDays * DAY) };
}

/**
 * The waiver expiry sent to the API for a chosen date (midnight UTC), or null when the date is
 * outside the accepted window. Midnight of the last allowed day stays under now + 180 days.
 */
export function waiverInstant(date: string, now: number = Date.now()): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const moment = Date.parse(`${date}T00:00:00.000Z`);
  if (Number.isNaN(moment)) return null;
  if (moment <= now || moment > now + SECURITY_LIMITS.waiverMaxDays * DAY) return null;
  return new Date(moment).toISOString();
}

/** "depuis 3 jours", "depuis aujourd’hui". */
export function findingAge(firstSeenAt: string, now: number = Date.now()): string {
  const days = Math.floor((now - Date.parse(firstSeenAt)) / DAY);
  if (days < 1) return "depuis aujourd’hui";
  if (days === 1) return "depuis hier";
  if (days < 60) return `depuis ${days} jours`;
  return `depuis ${Math.floor(days / 30)} mois`;
}

/** Normalizes typed input ("cve-2024-3094 ") to a valid CVE id, or null. */
export function normalizeCveId(value: string): string | null {
  const id = value.trim().toUpperCase();
  return CVE.test(id) ? id : null;
}

export function epssLabel(score: number): string {
  return `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 }).format(score * 100)} %`;
}

/** Prefilled chat message for "Demander à Hermès"; data only, the owner edits before sending. */
export function askHermesMessage(finding: SecurityFindingView): string {
  const ids = [finding.advisoryId, ...finding.cveIds.filter((id) => id !== finding.advisoryId)];
  const fix = finding.fixedIn ? `corrigé en ${finding.fixedIn}` : "sans correctif publié";
  return [
    `Analyse la vulnérabilité ${ids.join(" / ")} (${finding.priority}).`,
    `Composant : ${finding.component.name}@${finding.component.version} (${fix}).`,
    `Actif : ${finding.asset.label} (${finding.asset.key}).`,
    "Est-elle exploitable chez nous, et quel correctif recommandes-tu ?",
  ].join("\n");
}
