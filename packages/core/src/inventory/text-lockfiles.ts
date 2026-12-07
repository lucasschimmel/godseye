import {
  assertInputSize,
  finalizeComponents,
  invalidInventory,
  type ParsedComponent,
} from "./common.js";

const lines = (text: string) => text.split(/\r?\n/);

const REQUIREMENT =
  /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*===?\s*([A-Za-z0-9.!+_-]+)\s*(?:;.*)?$/;

/** `requirements.txt`: only exact `name==version` pins (other specifiers say nothing installed). */
export function parseRequirements(text: string): ParsedComponent[] {
  assertInputSize(text);
  const components: ParsedComponent[] = [];
  let logical = "";
  for (const raw of lines(text)) {
    const withoutComment = raw.replace(/(^|\s)#.*$/, "").trimEnd();
    if (withoutComment.endsWith("\\")) {
      logical += `${withoutComment.slice(0, -1)} `;
      continue;
    }
    const line = `${logical}${withoutComment}`.replace(/\s--hash[=\s]\S+/g, "").trim();
    logical = "";
    if (!line || line.startsWith("-")) continue;
    const match = REQUIREMENT.exec(line);
    if (!match) continue;
    components.push({
      ecosystem: "PyPI",
      name: match[1] ?? "",
      version: match[2] ?? "",
      scope: "unknown",
      direct: null,
    });
  }
  return finalizeComponents(components);
}

/** `Cargo.lock`: `[[package]]` blocks from a registry; local workspace and git crates are skipped. */
export function parseCargoLock(text: string): ParsedComponent[] {
  assertInputSize(text);
  if (!text.includes("[[package]]")) throw invalidInventory("Cargo.lock");
  const components: ParsedComponent[] = [];
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const field = (name: string) =>
      new RegExp(`^${name}\\s*=\\s*"([^"]*)"\\s*$`, "m").exec(block.split(/^\[/m)[0] ?? "")?.[1];
    const name = field("name");
    const version = field("version");
    const source = field("source");
    if (!name || !version || !source?.startsWith("registry+")) continue;
    components.push({ ecosystem: "crates.io", name, version, scope: "unknown", direct: null });
  }
  return finalizeComponents(components);
}

/** `go.sum`: `module version hash` lines; `/go.mod` hash lines collapse onto the module version. */
export function parseGoSum(text: string): ParsedComponent[] {
  assertInputSize(text);
  const components: ParsedComponent[] = [];
  for (const raw of lines(text)) {
    const [module, version] = raw.trim().split(/\s+/);
    if (!module || !version) continue;
    components.push({
      ecosystem: "Go",
      name: module,
      version: version.replace(/\/go\.mod$/, ""),
      scope: "unknown",
      direct: null,
    });
  }
  return finalizeComponents(components);
}

/**
 * `dpkg-query -W -f='${Package}\t${Version}\n'` output. Optional third and fourth columns
 * (`${source:Package}\t${source:Version}`) are preferred when present, because Debian and Ubuntu
 * advisories name source packages.
 */
export function parseDpkgQuery(
  text: string,
  ecosystem: "Debian" | "Ubuntu" = "Debian",
): ParsedComponent[] {
  assertInputSize(text);
  const components: ParsedComponent[] = [];
  for (const raw of lines(text)) {
    const columns = raw.split("\t").map((value) => value.trim());
    const binary = (columns[0] ?? "").replace(/:[a-z0-9]+$/, "");
    const version = columns[1] ?? "";
    if (!binary || !version) continue;
    const sourceName = columns[2] || binary;
    const sourceVersion = columns[3] || version;
    components.push({
      ecosystem,
      name: sourceName,
      version: sourceVersion,
      scope: "runtime",
      direct: null,
    });
  }
  return finalizeComponents(components);
}
