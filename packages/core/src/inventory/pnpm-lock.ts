import {
  assertInputSize,
  finalizeComponents,
  invalidInventory,
  isNonRegistryVersion,
  type ParsedComponent,
  splitAtVersion,
} from "./common.js";

interface Line {
  indent: number;
  key: string;
  value: string;
}

function readLine(raw: string): Line | null {
  if (!raw.trim() || raw.trimStart().startsWith("#")) return null;
  const indent = raw.length - raw.trimStart().length;
  const body = raw.trim();
  const match = /^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^:]+?):(?:\s+(.*))?$/.exec(body);
  if (!match) return { indent, key: body, value: "" };
  let key = match[1] ?? "";
  if (key.startsWith("'")) key = key.slice(1, -1).replaceAll("''", "'");
  else if (key.startsWith('"')) key = key.slice(1, -1);
  return { indent, key, value: (match[2] ?? "").trim() };
}

/** `/name@1.0.0(peer@2)` or `name@1.0.0` -> name and version; null for links and tarballs. */
function packageFromKey(key: string): { name: string; version: string } | null {
  const bare = key.replace(/^\//, "").replace(/\(.*$/, "");
  const parsed = splitAtVersion(bare);
  if (!parsed || isNonRegistryVersion(parsed.version) || parsed.version.includes(":")) return null;
  return parsed;
}

const DIRECT_SECTIONS: Record<string, "runtime" | "development"> = {
  dependencies: "runtime",
  optionalDependencies: "runtime",
  devDependencies: "development",
};

interface PnpmState {
  section: string;
  importer: string | null;
  directSection: "runtime" | "development" | null;
  current: ParsedComponent | null;
}

function visitImporters(line: Line, state: PnpmState, direct: Map<string, string>) {
  const topLevel = state.section !== "importers";
  const importerIndent = topLevel ? -1 : 2;
  const sectionIndent = topLevel ? 0 : 4;
  if (!topLevel && line.indent === importerIndent) {
    state.importer = line.key;
    state.directSection = null;
  } else if (line.indent === sectionIndent) {
    state.directSection = DIRECT_SECTIONS[line.key] ?? null;
  } else if (
    line.indent === sectionIndent + 2 &&
    state.directSection &&
    (topLevel || state.importer === ".")
  ) {
    direct.set(line.key, state.directSection);
  }
}

/**
 * Minimal line-based `pnpm-lock.yaml` reader (lockfile v6 to v9): package keys under `packages:`,
 * `dev: true|false` flags (v6) and the root importer's direct dependencies.
 */
export function parsePnpmLock(text: string): ParsedComponent[] {
  assertInputSize(text);
  if (!/^lockfileVersion:/m.test(text)) throw invalidInventory("pnpm-lock.yaml");
  const state: PnpmState = { section: "", importer: null, directSection: null, current: null };
  const direct = new Map<string, string>();
  const components: ParsedComponent[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = readLine(raw);
    if (!line) continue;
    if (line.indent === 0) {
      state.section = line.key;
      state.current = null;
      if (state.section in DIRECT_SECTIONS) visitImporters(line, state, direct);
      continue;
    }
    if (state.section === "importers" || state.section in DIRECT_SECTIONS) {
      visitImporters(line, state, direct);
    } else if (state.section === "packages" && line.indent === 2) {
      const parsed = packageFromKey(line.key);
      state.current = parsed
        ? { ecosystem: "npm", ...parsed, scope: "unknown", direct: false }
        : null;
      if (state.current) components.push(state.current);
    } else if (state.section === "packages" && line.indent === 4 && state.current) {
      if (line.key === "dev" && line.value === "true") state.current.scope = "development";
      if (line.key === "dev" && line.value === "false") state.current.scope = "runtime";
    }
  }
  for (const component of components) {
    const scope = direct.get(component.name);
    if (!scope) continue;
    component.direct = true;
    if (component.scope === "unknown") component.scope = scope as "runtime" | "development";
  }
  return finalizeComponents(components);
}
