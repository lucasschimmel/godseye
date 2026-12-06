/**
 * Version comparators used by the deterministic advisory matcher. Each returns a negative number,
 * zero or a positive number, or `null` when a version cannot be parsed by that scheme. A `null`
 * comparison never counts as a match: the matcher then relies on the advisory's explicit list.
 */
export type VersionComparator = (a: string, b: string) => number | null;

function compareNumeric(a: string, b: string): number {
  const x = a.replace(/^0+(?=\d)/, "");
  const y = b.replace(/^0+(?=\d)/, "");
  if (x.length !== y.length) return x.length - y.length;
  return x < y ? -1 : x > y ? 1 : 0;
}

interface SemVer {
  core: [string, string, string];
  pre: string[];
}

const SEMVER =
  /^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(value: string): SemVer | null {
  const match = SEMVER.exec(value.trim());
  if (!match) return null;
  return {
    core: [match[1] ?? "0", match[2] ?? "0", match[3] ?? "0"],
    pre: match[4] ? match[4].split(".") : [],
  };
}

function comparePreIdentifier(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return compareNumeric(a, b);
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Semantic Versioning 2.0 precedence (build metadata ignored, leading `v` tolerated). */
export const compareSemver: VersionComparator = (a, b) => {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (let index = 0; index < 3; index++) {
    const order = compareNumeric(x.core[index] ?? "0", y.core[index] ?? "0");
    if (order !== 0) return order;
  }
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  const length = Math.min(x.pre.length, y.pre.length);
  for (let index = 0; index < length; index++) {
    const order = comparePreIdentifier(x.pre[index] ?? "", y.pre[index] ?? "");
    if (order !== 0) return order;
  }
  return x.pre.length - y.pre.length;
};

// PEP 440 ------------------------------------------------------------------------------------

interface Pep440 {
  epoch: number;
  release: number[];
  /** [phase rank, number]; phase a=0, b=1, rc=2. Sentinels encode "absent". */
  pre: [number, number];
  post: number;
  dev: number;
  local: string;
}

const PEP440 =
  /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d+)?)?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d+)?)?(?:[-_.]?(dev)[-_.]?(\d+)?)?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/;
const PHASES: Record<string, number> = {
  a: 0,
  alpha: 0,
  b: 1,
  beta: 1,
  c: 2,
  rc: 2,
  pre: 2,
  preview: 2,
};

export function parsePep440(value: string): Pep440 | null {
  const match = PEP440.exec(value.trim().toLowerCase());
  if (!match) return null;
  const release = (match[2] ?? "0").split(".").map(Number);
  while (release.length > 1 && release[release.length - 1] === 0) release.pop();
  const hasPre = match[3] !== undefined;
  const hasPost = match[5] !== undefined || match[6] !== undefined;
  const hasDev = match[8] !== undefined;
  let pre: [number, number] = [Number.POSITIVE_INFINITY, 0];
  if (hasPre) pre = [PHASES[match[3] ?? "a"] ?? 0, Number(match[4] ?? 0)];
  // A dev release without pre/post sorts before every pre-release of the same release.
  else if (hasDev && !hasPost) pre = [Number.NEGATIVE_INFINITY, 0];
  return {
    epoch: Number(match[1] ?? 0),
    release,
    pre,
    post: hasPost ? Number(match[5] ?? match[7] ?? 0) : Number.NEGATIVE_INFINITY,
    dev: hasDev ? Number(match[9] ?? 0) : Number.POSITIVE_INFINITY,
    local: match[10] ?? "",
  };
}

function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareLocal(a: string, b: string): number {
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const x = a.split(/[-_.]/);
  const y = b.split(/[-_.]/);
  for (let index = 0; index < Math.min(x.length, y.length); index++) {
    const order = comparePreIdentifier(x[index] ?? "", y[index] ?? "");
    if (order !== 0) return order;
  }
  return x.length - y.length;
}

/** PEP 440 ordering: epoch, release, pre, post, dev and local segments. */
export const comparePep440: VersionComparator = (a, b) => {
  const x = parsePep440(a);
  const y = parsePep440(b);
  if (!x || !y) return null;
  const steps = [
    () => compareNumbers(x.epoch, y.epoch),
    () => {
      for (let index = 0; index < Math.max(x.release.length, y.release.length); index++) {
        const order = compareNumbers(x.release[index] ?? 0, y.release[index] ?? 0);
        if (order !== 0) return order;
      }
      return 0;
    },
    () => compareNumbers(x.pre[0], y.pre[0]) || compareNumbers(x.pre[1], y.pre[1]),
    () => compareNumbers(x.post, y.post),
    () => compareNumbers(x.dev, y.dev),
    () => compareLocal(x.local, y.local),
  ];
  for (const step of steps) {
    const order = step();
    if (order !== 0) return order;
  }
  return 0;
};

// dpkg -----------------------------------------------------------------------------------------

function dpkgOrder(character: string): number {
  if (character === "") return 0;
  if (character === "~") return -1;
  if (/\d/.test(character)) return 0;
  if (/[A-Za-z]/.test(character)) return character.charCodeAt(0);
  return character.charCodeAt(0) + 256;
}

const isDigit = (character: string) => character >= "0" && character <= "9";

/** dpkg `verrevcmp`: alternating non-digit (with `~` lowest) and numeric runs. */
export function verrevcmp(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    while ((i < a.length && !isDigit(a.charAt(i))) || (j < b.length && !isDigit(b.charAt(j)))) {
      const order = dpkgOrder(a.charAt(i)) - dpkgOrder(b.charAt(j));
      if (order !== 0) return order;
      i++;
      j++;
    }
    while (a.charAt(i) === "0") i++;
    while (b.charAt(j) === "0") j++;
    let firstDiff = 0;
    while (isDigit(a.charAt(i)) && isDigit(b.charAt(j))) {
      if (firstDiff === 0) firstDiff = a.charCodeAt(i) - b.charCodeAt(j);
      i++;
      j++;
    }
    if (isDigit(a.charAt(i))) return 1;
    if (isDigit(b.charAt(j))) return -1;
    if (firstDiff !== 0) return firstDiff;
  }
  return 0;
}

interface DpkgVersion {
  epoch: number;
  upstream: string;
  revision: string;
}

export function parseDpkg(value: string): DpkgVersion | null {
  const text = value.trim();
  if (!text || /\s/.test(text)) return null;
  const colon = text.indexOf(":");
  let epoch = 0;
  let rest = text;
  if (colon >= 0) {
    const raw = text.slice(0, colon);
    if (!/^\d+$/.test(raw)) return null;
    epoch = Number(raw);
    rest = text.slice(colon + 1);
  }
  const hyphen = rest.lastIndexOf("-");
  const upstream = hyphen >= 0 ? rest.slice(0, hyphen) : rest;
  const revision = hyphen >= 0 ? rest.slice(hyphen + 1) : "";
  if (!/^\d/.test(upstream) || !/^[A-Za-z0-9.+~:-]+$/.test(upstream)) return null;
  if (revision && !/^[A-Za-z0-9.+~]+$/.test(revision)) return null;
  return { epoch, upstream, revision };
}

/** Debian/Ubuntu package version ordering (`dpkg --compare-versions`). */
export const compareDpkg: VersionComparator = (a, b) => {
  const x = parseDpkg(a);
  const y = parseDpkg(b);
  if (!x || !y) return null;
  if (x.epoch !== y.epoch) return x.epoch - y.epoch;
  return verrevcmp(x.upstream, y.upstream) || verrevcmp(x.revision, y.revision);
};

/** Comparator for OSV `ECOSYSTEM` ranges; `null` means "exact version lists only, never guess". */
export function ecosystemComparator(ecosystem: string): VersionComparator | null {
  switch (ecosystem) {
    case "npm":
    case "crates.io":
    case "Go":
      return compareSemver;
    case "PyPI":
      return comparePep440;
    case "Debian":
    case "Ubuntu":
      return compareDpkg;
    default:
      return null;
  }
}
