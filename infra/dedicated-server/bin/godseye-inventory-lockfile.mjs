#!/usr/bin/env node
/**
 * Standalone lockfile reader for host-side inventory collection (ADR-022). It imports nothing from
 * the repository at runtime so it can run on any host with Node or Bun. It reads `bun.lock`
 * (text format) or `package-lock.json` (v2/v3) and prints one SubmitInventory document
 * (packages/contracts/src/security.ts) on stdout. This is a minimal reader: the control API
 * re-validates every submission with its own schema, and its full parsers live in
 * packages/core/src/inventory/.
 *
 *   godseye-inventory-lockfile.mjs --lockfile PATH --asset-key KEY --label TEXT --reference REF
 *     [--asset-kind platform] [--exposure private] [--format auto|bun|npm]
 */
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Mirrors SECURITY_LIMITS.componentsPerSnapshot and AssetKey in the contracts package. */
export const COMPONENT_LIMIT = 20_000;
const ASSET_KEY = /^[a-z][a-z0-9-]{0,15}:[a-zA-Z0-9._/@:+-]{1,180}$/;
const ASSET_KINDS = ["image", "repository", "platform", "service", "host"];
const EXPOSURES = ["public", "private", "unknown"];
const VERSION = /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/;
const SCOPE_RANK = { unknown: 0, development: 1, runtime: 2 };

/** Removes trailing commas outside strings so bun.lock (JSONC-like) parses as JSON. */
export function stripTrailingCommas(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === "\\") {
        out += text[i + 1] ?? "";
        i += 1;
      } else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    if (char === ",") {
      const rest = text.slice(i + 1).match(/^\s*([}\]])/);
      if (rest) continue;
    }
    out += char;
  }
  return out;
}

/** Splits `name@version` (scoped names keep their leading `@`). */
function splitSpecifier(specifier) {
  if (typeof specifier !== "string") return null;
  const at = specifier.lastIndexOf("@");
  if (at <= 0) return null;
  return { name: specifier.slice(0, at), version: specifier.slice(at + 1) };
}

function directScopes(workspaces) {
  const scopes = new Map();
  for (const workspace of Object.values(workspaces ?? {})) {
    for (const [field, scope] of [
      ["devDependencies", "development"],
      ["dependencies", "runtime"],
      ["optionalDependencies", "runtime"],
      ["peerDependencies", "runtime"],
    ]) {
      for (const name of Object.keys(workspace?.[field] ?? {})) {
        const known = scopes.get(name);
        if (!known || SCOPE_RANK[scope] > SCOPE_RANK[known]) scopes.set(name, scope);
      }
    }
  }
  return scopes;
}

/** Reads registry packages from a bun.lock text document; workspace, git and file entries are skipped. */
export function parseBunLock(text) {
  const lock = JSON.parse(stripTrailingCommas(text));
  if (typeof lock !== "object" || lock === null || typeof lock.packages !== "object")
    throw new Error("Not a bun.lock document");
  const direct = directScopes(lock.workspaces);
  const components = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    const parsed = Array.isArray(entry) ? splitSpecifier(entry[0]) : null;
    if (!parsed || !VERSION.test(parsed.version)) continue;
    const topLevel = key === parsed.name;
    const scope = topLevel ? direct.get(parsed.name) : undefined;
    components.push({
      name: parsed.name,
      version: parsed.version,
      scope: scope ?? "unknown",
      direct: topLevel ? direct.has(parsed.name) : false,
    });
  }
  return components;
}

/** Reads installed packages from a package-lock.json v2/v3 document. */
export function parsePackageLock(text) {
  const lock = JSON.parse(text);
  if (typeof lock !== "object" || lock === null || typeof lock.packages !== "object")
    throw new Error("Not a package-lock.json v2/v3 document");
  const root = lock.packages[""] ?? {};
  const direct = directScopes({ root });
  const components = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path || entry?.link || typeof entry?.version !== "string") continue;
    const marker = path.lastIndexOf("node_modules/");
    const name = entry.name ?? (marker >= 0 ? path.slice(marker + "node_modules/".length) : "");
    if (!name || !VERSION.test(entry.version)) continue;
    const topLevel = path === `node_modules/${name}`;
    components.push({
      name,
      version: entry.version,
      scope: entry.dev ? "development" : "runtime",
      direct: topLevel && direct.has(name),
    });
  }
  return components;
}

/** Merges duplicates by name and version; the widest scope and any direct use win. */
export function dedupe(components) {
  const merged = new Map();
  for (const component of components) {
    const key = `${component.name}@${component.version}`;
    const known = merged.get(key);
    if (!known) merged.set(key, { ...component });
    else {
      known.direct = known.direct || component.direct;
      if (SCOPE_RANK[component.scope] > SCOPE_RANK[known.scope]) known.scope = component.scope;
    }
  }
  return [...merged.values()].sort((a, b) =>
    a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name),
  );
}

/** Builds a SubmitInventory document; throws on any value the contract would refuse. */
export function buildInventory(options, components) {
  if (!ASSET_KEY.test(options.assetKey ?? "")) throw new Error("Invalid asset key");
  if (!ASSET_KINDS.includes(options.assetKind)) throw new Error("Invalid asset kind");
  if (!EXPOSURES.includes(options.exposure)) throw new Error("Invalid exposure");
  const label = String(options.label ?? "").trim();
  const reference = String(options.reference ?? "").trim();
  if (!label || label.length > 120) throw new Error("Invalid label");
  if (!reference || reference.length > 200) throw new Error("Invalid reference");
  const unique = dedupe(components).filter((c) => c.name.length <= 214 && c.version.length <= 128);
  if (unique.length > COMPONENT_LIMIT) throw new Error("Too many components for one snapshot");
  return {
    asset: {
      key: options.assetKey,
      kind: options.assetKind,
      label,
      projectId: null,
      environmentId: null,
      exposure: options.exposure,
    },
    source: "lockfile",
    reference,
    components: unique.map((c) => ({ ecosystem: "npm", ...c })),
  };
}

const FLAGS = {
  "--lockfile": "lockfile",
  "--asset-key": "assetKey",
  "--asset-kind": "assetKind",
  "--label": "label",
  "--exposure": "exposure",
  "--reference": "reference",
  "--format": "format",
};

export function parseArguments(argv) {
  const options = { assetKind: "platform", exposure: "private", format: "auto" };
  if (argv.length % 2) throw new Error("Invalid arguments");
  for (let i = 0; i < argv.length; i += 2) {
    const field = FLAGS[argv[i]];
    if (!field || argv[i + 1] === undefined) throw new Error("Invalid arguments");
    options[field] = argv[i + 1];
  }
  if (!options.lockfile) throw new Error("--lockfile is required");
  if (!["auto", "bun", "npm"].includes(options.format)) throw new Error("Invalid format");
  return options;
}

export function inventoryFromFile(options) {
  const text = readFileSync(resolve(options.lockfile), "utf8");
  const format =
    options.format !== "auto"
      ? options.format
      : basename(options.lockfile) === "package-lock.json"
        ? "npm"
        : "bun";
  const components = format === "npm" ? parsePackageLock(text) : parseBunLock(text);
  return buildInventory(options, components);
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invoked) {
  try {
    process.stdout.write(
      `${JSON.stringify(inventoryFromFile(parseArguments(process.argv.slice(2))))}\n`,
    );
  } catch (error) {
    // Only our own fixed messages are printed; lockfile content is never echoed.
    const message = error instanceof SyntaxError ? "Lockfile is not valid JSON" : error.message;
    process.stderr.write(`godseye-inventory-lockfile: ${message}\n`);
    process.exitCode = 1;
  }
}
