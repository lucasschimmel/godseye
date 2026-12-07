/**
 * CVSS v3.0/v3.1 base score from a vector string (FIRST specification, section 7 and Appendix A).
 * Returns null when the vector is not a complete, well-formed v3 base vector.
 */
const WEIGHTS = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  CIA: { H: 0.56, L: 0.22, N: 0 },
} as const;
const PRIVILEGES = {
  U: { N: 0.85, L: 0.62, H: 0.27 },
  C: { N: 0.85, L: 0.68, H: 0.5 },
} as const;
const BASE_METRICS = ["AV", "AC", "PR", "UI", "S", "C", "I", "A"] as const;
type BaseMetric = (typeof BASE_METRICS)[number];

export function cvss3BaseScore(vector: string): number | null {
  const parsed = parseV3(vector);
  if (!parsed) return null;
  const { version, metrics } = parsed;
  const scope = metrics.S as "U" | "C";
  const weights = [
    pick(WEIGHTS.AV, metrics.AV),
    pick(WEIGHTS.AC, metrics.AC),
    pick(PRIVILEGES[scope], metrics.PR),
    pick(WEIGHTS.UI, metrics.UI),
    pick(WEIGHTS.CIA, metrics.C),
    pick(WEIGHTS.CIA, metrics.I),
    pick(WEIGHTS.CIA, metrics.A),
  ];
  if (weights.some((value) => value === null)) return null;
  const [av, ac, pr, ui, c, i, a] = weights as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = scope === "U" ? 6.42 * iss : 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * av * ac * pr * ui;
  const raw = scope === "U" ? impact + exploitability : 1.08 * (impact + exploitability);
  return roundUp(Math.min(raw, 10), version);
}

function parseV3(
  vector: string,
): { version: "3.0" | "3.1"; metrics: Record<BaseMetric, string> } | null {
  const parts = vector.trim().split("/");
  const head = parts.shift();
  if (head !== "CVSS:3.0" && head !== "CVSS:3.1") return null;
  const metrics: Partial<Record<string, string>> = {};
  for (const part of parts) {
    const [key, value, extra] = part.split(":");
    if (!key || !value || extra !== undefined || key in metrics) return null;
    metrics[key] = value;
  }
  if (metrics.S !== "U" && metrics.S !== "C") return null;
  for (const metric of BASE_METRICS) if (metrics[metric] === undefined) return null;
  return {
    version: head === "CVSS:3.0" ? "3.0" : "3.1",
    metrics: metrics as Record<BaseMetric, string>,
  };
}

function pick(table: Record<string, number>, key: string): number | null {
  return Object.hasOwn(table, key) ? (table[key] as number) : null;
}

/** v3.1 Roundup (Appendix A, floating-point safe); v3.0 uses the plain ceiling to one decimal. */
function roundUp(value: number, version: "3.0" | "3.1"): number {
  if (version === "3.0") return Math.ceil(value * 10) / 10;
  const integer = Math.round(value * 100_000);
  if (integer % 10_000 === 0) return integer / 100_000;
  return (Math.floor(integer / 10_000) + 1) / 10;
}
