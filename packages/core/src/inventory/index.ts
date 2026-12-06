import { DomainError } from "../errors.js";
import type { ParsedComponent } from "./common.js";
import { parseCycloneDx } from "./cyclonedx.js";
import { parseBunLock, parsePackageLock } from "./npm-lockfiles.js";
import { parsePnpmLock } from "./pnpm-lock.js";
import { parseCargoLock, parseDpkgQuery, parseGoSum, parseRequirements } from "./text-lockfiles.js";

export { INVENTORY_INPUT_MAX_BYTES, type ParsedComponent } from "./common.js";
export { type PackageUrl, parseCycloneDx, parsePurl } from "./cyclonedx.js";
export { parseBunLock, parsePackageLock } from "./npm-lockfiles.js";
export { parsePnpmLock } from "./pnpm-lock.js";
export { parseCargoLock, parseDpkgQuery, parseGoSum, parseRequirements } from "./text-lockfiles.js";

export const INVENTORY_FORMATS = [
  "bun.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "requirements.txt",
  "Cargo.lock",
  "go.sum",
  "cyclonedx",
  "dpkg",
] as const;
export type InventoryFormat = (typeof INVENTORY_FORMATS)[number];

const PARSERS: Record<InventoryFormat, (text: string) => ParsedComponent[]> = {
  "bun.lock": parseBunLock,
  "package-lock.json": parsePackageLock,
  "pnpm-lock.yaml": parsePnpmLock,
  "requirements.txt": parseRequirements,
  "Cargo.lock": parseCargoLock,
  "go.sum": parseGoSum,
  cyclonedx: parseCycloneDx,
  dpkg: (text) => parseDpkgQuery(text),
};

/** Parses one lockfile, SBOM or package listing into bounded, deduplicated components. */
export function parseInventoryDocument(format: InventoryFormat, text: string): ParsedComponent[] {
  const parser = PARSERS[format];
  if (!parser) throw new DomainError("INVENTORY_UNSUPPORTED", "Unsupported inventory format", 422);
  return parser(text);
}

/** Format guessed from a lockfile's base name; null when the name is not a known lockfile. */
export function inventoryFormatFor(fileName: string): InventoryFormat | null {
  const base = fileName.replace(/^.*[\\/]/, "");
  if ((INVENTORY_FORMATS as readonly string[]).includes(base) && base !== "cyclonedx")
    return base as InventoryFormat;
  if (/\.(cdx|cyclonedx)\.json$/i.test(base)) return "cyclonedx";
  if (/^requirements.*\.txt$/i.test(base)) return "requirements.txt";
  return null;
}
