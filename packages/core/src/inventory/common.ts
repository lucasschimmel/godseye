import { SECURITY_LIMITS, type SecurityEcosystem } from "@godseye/contracts";
import { DomainError } from "../errors.js";

/** One parsed inventory component, ready for `SubmitInventory.components`. */
export interface ParsedComponent {
  ecosystem: SecurityEcosystem;
  name: string;
  version: string;
  scope: "runtime" | "development" | "unknown";
  direct: boolean | null;
}

export const INVENTORY_INPUT_MAX_BYTES = 32 * 1024 * 1024;

export function assertInputSize(text: string): void {
  // UTF-16 length bounds the work before measuring the UTF-8 size.
  if (
    text.length > INVENTORY_INPUT_MAX_BYTES ||
    Buffer.byteLength(text, "utf8") > INVENTORY_INPUT_MAX_BYTES
  )
    throw new DomainError("INVENTORY_TOO_LARGE", "Inventory input exceeds 32 MiB", 413);
}

export function invalidInventory(format: string): DomainError {
  return new DomainError("INVENTORY_INVALID", `The ${format} input cannot be parsed`, 422);
}

const SCOPE_RANK = { runtime: 2, unknown: 1, development: 0 } as const;
const sortKey = (c: ParsedComponent) => `${c.ecosystem}\u0000${c.name}\u0000${c.version}`;

/**
 * Deduplicates by (ecosystem, name, version), keeping the most conservative scope (runtime wins)
 * and `direct` when any occurrence is direct, then enforces the component bound.
 */
export function finalizeComponents(components: Iterable<ParsedComponent>): ParsedComponent[] {
  const merged = new Map<string, ParsedComponent>();
  for (const component of components) {
    const name = component.name.trim();
    const version = component.version.trim();
    if (!name || !version || name.length > 214 || version.length > 128) continue;
    const key = sortKey({ ...component, name, version });
    const existing = merged.get(key);
    if (!existing) {
      if (merged.size >= SECURITY_LIMITS.componentsPerSnapshot)
        throw new DomainError(
          "INVENTORY_TOO_LARGE",
          `Inventory exceeds ${SECURITY_LIMITS.componentsPerSnapshot} components`,
          413,
        );
      merged.set(key, { ...component, name, version });
      continue;
    }
    if (SCOPE_RANK[component.scope] > SCOPE_RANK[existing.scope]) existing.scope = component.scope;
    if (component.direct === true) existing.direct = true;
    else if (existing.direct === null) existing.direct = component.direct;
  }
  return [...merged.values()].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
}

/** Splits `name@version`, keeping a leading `@scope/` in the name. */
export function splitAtVersion(value: string): { name: string; version: string } | null {
  const at = value.lastIndexOf("@");
  if (at <= 0) return null;
  return { name: value.slice(0, at), version: value.slice(at + 1) };
}

const NON_REGISTRY =
  /^(workspace|link|file|portal|patch|git|git\+[a-z]+|github|gitlab|bitbucket|npm|https?):/i;

/** Versions that do not describe a registry release (workspace, link, git, file, URL). */
export function isNonRegistryVersion(version: string): boolean {
  return !version || NON_REGISTRY.test(version) || version.includes("/");
}

function stripJsonc(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === '"') {
      let end = index + 1;
      while (end < text.length && text.charAt(end) !== '"')
        end += text.charAt(end) === "\\" ? 2 : 1;
      out += text.slice(index, end + 1);
      index = end + 1;
    } else if (character === "/" && text.charAt(index + 1) === "/") {
      while (index < text.length && text.charAt(index) !== "\n") index++;
    } else if (character === "/" && text.charAt(index + 1) === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end < 0 ? text.length : end + 2;
    } else if (character === ",") {
      let next = index + 1;
      while (next < text.length && /\s/.test(text.charAt(next))) next++;
      if (text.charAt(next) !== "}" && text.charAt(next) !== "]") out += character;
      index++;
    } else {
      out += character;
      index++;
    }
  }
  return out;
}

export function parseJson(text: string, format: string, jsonc = false): unknown {
  try {
    return JSON.parse(jsonc ? stripJsonc(text) : text);
  } catch (error) {
    if (error instanceof SyntaxError) throw invalidInventory(format);
    throw error;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringKeys(value: unknown): string[] {
  return isRecord(value) ? Object.keys(value) : [];
}
