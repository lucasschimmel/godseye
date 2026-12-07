/** Fixed manifest allowlist for read-only dependency inventory; never caller-extensible. */
export const LOCKFILE_NAMES = [
  "bun.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "requirements.txt",
  "poetry.lock",
  "Cargo.lock",
  "go.sum",
  "composer.lock",
  "Gemfile.lock",
] as const;
export const GITHUB_CONTENT_LIMITS = {
  maxFileBytes: 5 * 1024 * 1024,
  /** Base64 of 5 MiB plus line breaks and the JSON envelope. */
  maxResponseBytes: 8 * 1024 * 1024,
  maxPathBytes: 1024,
  maxSegments: 32,
} as const;
const segmentSafe = (s: string) =>
  s.length >= 1 &&
  s.length <= 255 &&
  ![...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f || c === "\\");
/** Relative repository path: no absolute, traversal, Git metadata, control or backslash bytes. */
export function isSafeRepositoryPath(path: string) {
  if (!path || Buffer.byteLength(path, "utf8") > GITHUB_CONTENT_LIMITS.maxPathBytes) return false;
  const segments = path.split("/");
  return (
    segments.length <= GITHUB_CONTENT_LIMITS.maxSegments &&
    segments.every(
      (s) => segmentSafe(s) && s !== "." && s !== ".." && s.toLowerCase() !== ".git" && s.trim(),
    )
  );
}
/** A fixed lockfile name at repository root or exactly one directory deep. */
export function isLockfilePath(path: string) {
  if (!isSafeRepositoryPath(path)) return false;
  const segments = path.split("/");
  const name = segments.at(-1) ?? "";
  return segments.length <= 2 && (LOCKFILE_NAMES as readonly string[]).includes(name);
}
export function encodeRepositoryPath(path: string) {
  return path.split("/").map(encodeURIComponent).join("/");
}
export function repositoryRoot(fullName: string) {
  return `/repos/${fullName.split("/").map(encodeURIComponent).join("/")}`;
}
