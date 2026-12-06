import type { FINDING_REASONS, FindingPriority, SecuritySeverity } from "@godseye/contracts";

export type FindingReason = (typeof FINDING_REASONS)[number];

export interface PriorityInput {
  severity: SecuritySeverity;
  kev: { ransomware: boolean } | null;
  epssScore: number | null;
  exposure: "public" | "private" | "unknown";
  scope: "runtime" | "development" | "unknown";
  fixedIn: string | null;
  /** The version match could not be confirmed by a local comparator (OSV named the package). */
  unverified?: boolean;
}

/** EPSS probability at or above which a finding is raised one level. */
export const EPSS_RAISE_THRESHOLD = 0.1;

const BASE: Record<SecuritySeverity, number> = {
  critical: 1,
  high: 2,
  medium: 3,
  low: 4,
  unknown: 4,
};

/**
 * Computed, never guessed: severity sets the base, KEV pins P1, EPSS and public exposure raise one
 * level each, development-only lowers one level (never below P4, never below a KEV P1).
 */
export function computePriority(input: PriorityInput): {
  priority: FindingPriority;
  reasons: FindingReason[];
} {
  const reasons: FindingReason[] = [`severity-${input.severity}`];
  let level = BASE[input.severity];
  const epssHigh = input.epssScore !== null && input.epssScore >= EPSS_RAISE_THRESHOLD;
  if (epssHigh) {
    level -= 1;
    reasons.push("epss-high");
  }
  if (input.exposure === "public") {
    level -= 1;
    reasons.push("exposed");
  }
  if (input.scope === "development") {
    level += 1;
    reasons.push("development-only");
  }
  if (input.kev) {
    level = 1;
    reasons.push("kev");
    if (input.kev.ransomware) reasons.push("kev-ransomware");
  }
  if (input.fixedIn) reasons.push("fix-available");
  if (input.unverified) reasons.push("range-unverified");
  const clamped = Math.min(4, Math.max(1, level));
  return { priority: `P${clamped}` as FindingPriority, reasons };
}

/** Severity level from a CVSS base score (FIRST qualitative scale). */
export function severityFromScore(
  score: number | null,
  declared?: "critical" | "high" | "medium" | "low" | null,
): SecuritySeverity {
  if (score === null || !Number.isFinite(score)) return declared ?? "unknown";
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  if (score >= 4) return "medium";
  if (score > 0) return "low";
  return declared ?? "unknown";
}
