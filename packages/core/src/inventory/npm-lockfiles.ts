import {
  assertInputSize,
  finalizeComponents,
  invalidInventory,
  isNonRegistryVersion,
  isRecord,
  type ParsedComponent,
  parseJson,
  splitAtVersion,
  stringKeys,
} from "./common.js";

type DirectScopes = Map<string, "runtime" | "development">;

function directScopes(manifest: unknown): DirectScopes {
  const scopes: DirectScopes = new Map();
  if (!isRecord(manifest)) return scopes;
  for (const name of stringKeys(manifest.devDependencies)) scopes.set(name, "development");
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"])
    for (const name of stringKeys(manifest[field])) scopes.set(name, "runtime");
  return scopes;
}

/**
 * `bun.lock` (text, JSONC). Each `packages` value starts with `"name@version"`; workspace, link,
 * file and git entries are skipped. Only root-workspace dependencies are marked direct.
 */
export function parseBunLock(text: string): ParsedComponent[] {
  assertInputSize(text);
  const document = parseJson(text, "bun.lock", true);
  if (!isRecord(document) || !isRecord(document.packages)) throw invalidInventory("bun.lock");
  const workspaces = isRecord(document.workspaces) ? document.workspaces : {};
  const direct = directScopes(workspaces[""]);
  const components: ParsedComponent[] = [];
  for (const [key, value] of Object.entries(document.packages)) {
    if (!Array.isArray(value) || typeof value[0] !== "string") continue;
    const parsed = splitAtVersion(value[0]);
    if (!parsed || isNonRegistryVersion(parsed.version)) continue;
    const scope = key === parsed.name ? direct.get(parsed.name) : undefined;
    components.push({
      ecosystem: "npm",
      name: parsed.name,
      version: parsed.version,
      scope: scope ?? "unknown",
      direct: scope !== undefined,
    });
  }
  return finalizeComponents(components);
}

/** `package-lock.json` v2/v3: `packages` keyed by `node_modules/...` paths; `dev` marks dev-only. */
export function parsePackageLock(text: string): ParsedComponent[] {
  assertInputSize(text);
  const document = parseJson(text, "package-lock.json");
  if (!isRecord(document) || !isRecord(document.packages))
    throw invalidInventory("package-lock.json");
  const direct = directScopes(document.packages[""]);
  const components: ParsedComponent[] = [];
  for (const [path, entry] of Object.entries(document.packages)) {
    const marker = path.lastIndexOf("node_modules/");
    if (marker < 0 || !isRecord(entry) || entry.link === true) continue;
    if (typeof entry.version !== "string" || isNonRegistryVersion(entry.version)) continue;
    const name = typeof entry.name === "string" ? entry.name : path.slice(marker + 13);
    const topLevel = path === `node_modules/${name}`;
    components.push({
      ecosystem: "npm",
      name,
      version: entry.version,
      scope: entry.dev === true ? "development" : "runtime",
      direct: topLevel && direct.has(name),
    });
  }
  return finalizeComponents(components);
}
