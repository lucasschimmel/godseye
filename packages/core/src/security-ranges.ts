import type { OsvAffected, OsvEvent } from "./security-ports.js";
import { compareSemver, ecosystemComparator, type VersionComparator } from "./security-versions.js";

/**
 * Local OSV range evaluation (https://ossf.github.io/osv-schema/#evaluation). A component is
 * affected when its version is listed explicitly, or falls inside a SEMVER/ECOSYSTEM range whose
 * versions the ecosystem's comparator can order. Unknown schemes are never guessed: an
 * `ECOSYSTEM` range of an ecosystem without a comparator, that exact event matches cannot decide,
 * is reported as affected but unverified. The advisory was mirrored because OSV named the package,
 * so dropping it would be a silent false negative.
 */

/** Package-name normalization so `affected[].package.name` and inventory names compare equal. */
export function normalizePackageName(ecosystem: string, name: string): string {
  const trimmed = name.trim();
  if (ecosystem === "npm") return trimmed.toLowerCase();
  if (ecosystem === "PyPI") return trimmed.toLowerCase().replace(/[-_.]+/g, "-");
  return trimmed;
}

/** OSV ecosystem of an advisory entry without its release suffix (`Debian:12` -> `Debian`). */
export function baseEcosystem(ecosystem: string): string {
  const colon = ecosystem.indexOf(":");
  return colon >= 0 ? ecosystem.slice(0, colon) : ecosystem;
}

export function packageKey(ecosystem: string, name: string): string {
  const base = baseEcosystem(ecosystem);
  return `${base}\u0000${normalizePackageName(base, name)}`;
}

export interface RangeVerdict {
  affected: boolean;
  /** Smallest `fixed` event above the version among the matching entries, if any. */
  fixedIn: string | null;
  /** False when `affected` rests only on ranges no local comparator could evaluate. */
  verified: boolean;
}

type Event = { kind: "introduced" | "fixed" | "last_affected" | "limit"; version: string };

function toEvent(event: OsvEvent): Event | null {
  if ("introduced" in event) return { kind: "introduced", version: event.introduced };
  if ("fixed" in event) return { kind: "fixed", version: event.fixed };
  if ("last_affected" in event) return { kind: "last_affected", version: event.last_affected };
  if ("limit" in event) return { kind: "limit", version: event.limit };
  return null;
}

/** Orders events; "0" sorts first. Returns null when any event version cannot be parsed. */
function sortEvents(events: OsvEvent[], compare: VersionComparator): Event[] | null {
  const parsed: Event[] = [];
  for (const raw of events) {
    const event = toEvent(raw);
    if (!event || typeof event.version !== "string") return null;
    if (event.version === "0" && event.kind === "introduced") {
      parsed.push(event);
      continue;
    }
    if (event.kind === "limit" && event.version === "*") continue;
    if (compare(event.version, event.version) === null) return null;
    parsed.push(event);
  }
  return parsed.sort((a, b) => {
    if (a.version === "0" && a.kind === "introduced") return -1;
    if (b.version === "0" && b.kind === "introduced") return 1;
    return compare(a.version, b.version) ?? 0;
  });
}

/** Evaluates one range for a parsed version; returns whether it is affected. */
export function inRange(version: string, events: OsvEvent[], compare: VersionComparator): boolean {
  const sorted = sortEvents(events, compare);
  if (!sorted || compare(version, version) === null) return false;
  let affected = false;
  for (const event of sorted) {
    if (event.kind === "introduced") {
      if (event.version === "0" || (compare(version, event.version) ?? -1) >= 0) affected = true;
    } else if (event.kind === "fixed") {
      if ((compare(version, event.version) ?? -1) >= 0) affected = false;
    } else if (event.kind === "last_affected") {
      if ((compare(version, event.version) ?? -1) > 0) affected = false;
    }
  }
  const limits = sorted.filter((event) => event.kind === "limit");
  if (limits.length > 0 && limits.every((limit) => (compare(version, limit.version) ?? 0) >= 0))
    return false;
  return affected;
}

function comparatorFor(type: string, ecosystem: string): VersionComparator | null {
  if (type === "SEMVER") return compareSemver;
  if (type === "ECOSYSTEM") return ecosystemComparator(ecosystem);
  return null;
}

function smallestFixedAbove(
  version: string,
  events: OsvEvent[],
  compare: VersionComparator,
  current: string | null,
): string | null {
  let best = current;
  for (const raw of events) {
    if (!("fixed" in raw) || typeof raw.fixed !== "string") continue;
    const above = compare(raw.fixed, version);
    if (above === null || above <= 0) continue;
    if (best === null || (compare(raw.fixed, best) ?? 0) < 0) best = raw.fixed;
  }
  return best;
}

/**
 * Exact-match evaluation of a range whose versions cannot be ordered locally: `affected` when the
 * version is an introduced/last_affected event, `not-affected` when it is a fixed or limit event,
 * otherwise `undecided`.
 */
function exactEventVerdict(
  version: string,
  events: readonly OsvEvent[],
): "affected" | "not-affected" | "undecided" {
  const kinds = new Set<Event["kind"]>();
  for (const raw of events) {
    const event = toEvent(raw);
    if (event?.version === version) kinds.add(event.kind);
  }
  if (kinds.has("fixed") || kinds.has("limit")) return "not-affected";
  if (kinds.has("introduced") || kinds.has("last_affected")) return "affected";
  return "undecided";
}

/**
 * Evaluates every `affected` entry of one advisory that names the package. `fixedIn` is only
 * reported when the version is affected.
 */
export function evaluateAffected(
  ecosystem: string,
  name: string,
  version: string,
  affected: readonly OsvAffected[],
): RangeVerdict {
  const key = packageKey(ecosystem, name);
  let hit = false;
  let undecided = false;
  let fixedIn: string | null = null;
  for (const entry of affected) {
    if (!entry?.package || packageKey(entry.package.ecosystem, entry.package.name) !== key)
      continue;
    const base = baseEcosystem(entry.package.ecosystem);
    if (Array.isArray(entry.versions) && entry.versions.includes(version)) hit = true;
    for (const range of entry.ranges ?? []) {
      if (!Array.isArray(range.events)) continue;
      const compare = comparatorFor(range.type, base);
      if (!compare) {
        if (range.type !== "ECOSYSTEM") continue;
        const exact = exactEventVerdict(version, range.events);
        if (exact === "affected") hit = true;
        else if (exact === "undecided") undecided = true;
        continue;
      }
      if (inRange(version, range.events, compare)) {
        hit = true;
        fixedIn = smallestFixedAbove(version, range.events, compare, fixedIn);
      }
    }
  }
  return { affected: hit || undecided, fixedIn: hit ? fixedIn : null, verified: hit };
}
