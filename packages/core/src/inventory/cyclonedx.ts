import type { SecurityEcosystem } from "@godseye/contracts";
import {
  assertInputSize,
  finalizeComponents,
  invalidInventory,
  isRecord,
  type ParsedComponent,
  parseJson,
} from "./common.js";

export interface PackageUrl {
  type: string;
  namespace: string | null;
  name: string;
  version: string | null;
  qualifiers: Record<string, string>;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    if (error instanceof URIError) return value;
    throw error;
  }
}

/** Parses a package URL (`pkg:type/namespace/name@version?qualifiers#subpath`). */
export function parsePurl(purl: string): PackageUrl | null {
  if (!purl.startsWith("pkg:")) return null;
  let rest = purl.slice(4).replace(/#.*$/, "");
  const qualifiers: Record<string, string> = {};
  const question = rest.indexOf("?");
  if (question >= 0) {
    for (const pair of rest.slice(question + 1).split("&")) {
      const [key, value] = pair.split("=");
      if (key && value !== undefined) qualifiers[key.toLowerCase()] = decode(value);
    }
    rest = rest.slice(0, question);
  }
  const at = rest.lastIndexOf("@");
  const version = at > rest.indexOf("/") ? decode(rest.slice(at + 1)) : null;
  if (version !== null) rest = rest.slice(0, at);
  const parts = rest.split("/").filter(Boolean).map(decode);
  const type = parts.shift()?.toLowerCase();
  const name = parts.pop();
  if (!type || !name) return null;
  return { type, namespace: parts.length ? parts.join("/") : null, name, version, qualifiers };
}

const TYPES: Record<string, SecurityEcosystem> = {
  npm: "npm",
  pypi: "PyPI",
  cargo: "crates.io",
  golang: "Go",
  deb: "Debian",
  apk: "Alpine",
  gem: "RubyGems",
  maven: "Maven",
  nuget: "NuGet",
  composer: "Packagist",
  githubactions: "GitHub Actions",
};

function nameFor(purl: PackageUrl, ecosystem: SecurityEcosystem): string {
  if (!purl.namespace) return purl.name;
  if (ecosystem === "Maven") return `${purl.namespace}:${purl.name}`;
  if (ecosystem === "npm" || ecosystem === "Go" || ecosystem === "Packagist")
    return `${purl.namespace}/${purl.name}`;
  if (ecosystem === "GitHub Actions") return `${purl.namespace}/${purl.name}`;
  return purl.name;
}

function property(component: Record<string, unknown>, names: string[]): string | null {
  if (!Array.isArray(component.properties)) return null;
  for (const entry of component.properties) {
    if (isRecord(entry) && typeof entry.name === "string" && names.includes(entry.name))
      return typeof entry.value === "string" && entry.value ? entry.value : null;
  }
  return null;
}

/** Debian/Ubuntu advisories name source packages; Trivy and Syft record them as properties. */
function osPackage(component: Record<string, unknown>, purl: PackageUrl, version: string) {
  const name = property(component, ["aquasecurity:trivy:SrcName", "syft:metadata:source"]);
  const sourceVersion = property(component, [
    "aquasecurity:trivy:SrcVersion",
    "syft:metadata:sourceVersion",
  ]);
  const epoch = property(component, ["aquasecurity:trivy:SrcEpoch"]) ?? purl.qualifiers.epoch;
  const chosen = sourceVersion ?? version;
  const withEpoch = epoch && epoch !== "0" && !chosen.includes(":") ? `${epoch}:${chosen}` : chosen;
  return { name: name ?? purl.name, version: withEpoch };
}

function toComponent(component: Record<string, unknown>): ParsedComponent | null {
  if (typeof component.purl !== "string") return null;
  const purl = parsePurl(component.purl);
  if (!purl) return null;
  let ecosystem = TYPES[purl.type];
  if (!ecosystem) return null;
  if (ecosystem === "Debian" && purl.namespace?.toLowerCase() === "ubuntu") ecosystem = "Ubuntu";
  const version =
    purl.version ?? (typeof component.version === "string" ? component.version : null);
  if (!version) return null;
  const scope = component.scope === "required" ? "runtime" : "unknown";
  if (ecosystem === "Debian" || ecosystem === "Ubuntu") {
    const os = osPackage(component, purl, version);
    return { ecosystem, name: os.name, version: os.version, scope: "runtime", direct: null };
  }
  return { ecosystem, name: nameFor(purl, ecosystem), version, scope, direct: null };
}

/** CycloneDX JSON SBOM (Trivy `--format cyclonedx`, Syft): components with package URLs. */
export function parseCycloneDx(text: string): ParsedComponent[] {
  assertInputSize(text);
  const document = parseJson(text, "CycloneDX");
  if (!isRecord(document) || document.bomFormat !== "CycloneDX")
    throw invalidInventory("CycloneDX");
  const components: ParsedComponent[] = [];
  const queue: unknown[] = Array.isArray(document.components) ? [...document.components] : [];
  let visited = 0;
  while (queue.length > 0) {
    const entry = queue.pop();
    if (!isRecord(entry)) continue;
    if (++visited > 200_000) throw invalidInventory("CycloneDX");
    if (Array.isArray(entry.components)) queue.push(...entry.components);
    const component = toComponent(entry);
    if (component) components.push(component);
  }
  return finalizeComponents(components);
}
