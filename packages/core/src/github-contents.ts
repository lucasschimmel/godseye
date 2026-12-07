import { createHash } from "node:crypto";
import { RepositoryConfiguration, type RepositoryConfigurationInput } from "@godseye/contracts";
import { z } from "zod";
import type { GithubAppTransport, GithubReadScope } from "./delivery-github.js";
import { DomainError, parseInput } from "./errors.js";
import {
  encodeRepositoryPath,
  GITHUB_CONTENT_LIMITS,
  isLockfilePath,
  repositoryRoot,
} from "./github-contents-paths.js";

export {
  isLockfilePath,
  isSafeRepositoryPath,
  LOCKFILE_NAMES,
} from "./github-contents-paths.js";

const Sha = z.string().regex(/^[a-f0-9]{40}$/);
const exactSha = (value: string) => parseInput(Sha, value);
const Commit = z.object({ sha: Sha, tree: z.object({ sha: Sha }) });
export const GithubTreeEntry = z.object({
  path: z.string().min(1).max(1024),
  mode: z.string().regex(/^[0-7]{6}$/),
  type: z.enum(["blob", "tree", "commit"]),
  sha: Sha,
  size: z.number().int().nonnegative().optional(),
});
export type GithubTreeEntryView = z.infer<typeof GithubTreeEntry>;
const Tree = z.object({ sha: Sha, truncated: z.boolean(), tree: z.array(GithubTreeEntry) });
const FileContents = z.object({
  type: z.string(),
  path: z.string(),
  sha: Sha,
  size: z.number().int().nonnegative(),
  encoding: z.string().optional(),
  content: z.string().optional(),
});
const Blob = z.object({
  sha: Sha,
  size: z.number().int().nonnegative(),
  encoding: z.literal("base64"),
  content: z.string(),
});
/** Regular file modes only: symlinks (120000) and submodules (160000) are never read or written. */
export const REGULAR_FILE_MODES = ["100644", "100755"] as const;
const MAX_DIRECTORIES = 64;
const MAX_LOCKFILES = 32;

export function gitBlobSha(bytes: Uint8Array) {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}
function decodeBase64Strict(text: string) {
  const compact = text.replace(/\n/g, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact))
    throw new DomainError("GITHUB_CONTENT_REJECTED", "Repository content encoding is invalid", 502);
  return Buffer.from(compact, "base64");
}
function readError(): never {
  throw new DomainError("GITHUB_CONTENT_REJECTED", "Repository content is not a regular file", 502);
}
export async function commitTreeSha(
  transport: GithubAppTransport,
  repository: RepositoryConfigurationInput,
  commitSha: string,
) {
  const sha = exactSha(commitSha);
  const root = repositoryRoot(repository.fullName);
  const commit = Commit.safeParse(
    await transport.get(`${root}/git/commits/${sha}`, repository.installationId, "installation"),
  );
  if (!commit.success || commit.data.sha !== sha) return readError();
  return commit.data.tree.sha;
}
export async function treeEntries(
  transport: GithubAppTransport,
  repository: RepositoryConfigurationInput,
  treeSha: string,
) {
  const root = repositoryRoot(repository.fullName);
  const tree = Tree.safeParse(
    await transport.get(
      `${root}/git/trees/${exactSha(treeSha)}`,
      repository.installationId,
      "installation",
    ),
  );
  if (!tree.success || tree.data.truncated || tree.data.tree.some((e) => e.path.includes("/")))
    return readError();
  return tree.data.tree;
}
/**
 * Reads one regular file at an exact commit through the allowlisted contents route; directories,
 * symlinks and submodules are refused, and the bytes must hash to the Git blob identity.
 */
export async function readFileAt(
  transport: GithubAppTransport,
  repository: RepositoryConfigurationInput,
  path: string,
  ref: string,
  scope?: GithubReadScope,
) {
  const root = repositoryRoot(repository.fullName);
  const raw = await transport.get(
    `${root}/contents/${encodeRepositoryPath(path)}?ref=${exactSha(ref)}`,
    repository.installationId,
    "installation",
    scope,
  );
  const file = FileContents.safeParse(raw);
  if (Array.isArray(raw) || !file.success || file.data.type !== "file" || file.data.path !== path)
    return readError();
  if (file.data.size > GITHUB_CONTENT_LIMITS.maxFileBytes)
    throw new DomainError("GITHUB_CONTENT_TOO_LARGE", "Repository file exceeds 5 MiB", 413);
  let bytes: Buffer;
  if (file.data.encoding === "base64" && file.data.content !== undefined)
    bytes = decodeBase64Strict(file.data.content);
  else if (file.data.encoding === "none") {
    // Files above 1 MB are served without inline content; the blob route is bounded separately.
    const blob = Blob.safeParse(
      await transport.get(
        `${root}/git/blobs/${file.data.sha}`,
        repository.installationId,
        "installation",
      ),
    );
    if (!blob.success || blob.data.sha !== file.data.sha) return readError();
    bytes = decodeBase64Strict(blob.data.content);
  } else return readError();
  if (bytes.byteLength !== file.data.size || gitBlobSha(bytes) !== file.data.sha)
    return readError();
  return { path, sha: file.data.sha, bytes };
}
function lockfileCandidates(entries: GithubTreeEntryView[], prefix: string) {
  return entries
    .filter(
      (e) =>
        e.type === "blob" &&
        (REGULAR_FILE_MODES as readonly string[]).includes(e.mode) &&
        (e.size ?? 0) <= GITHUB_CONTENT_LIMITS.maxFileBytes &&
        isLockfilePath(`${prefix}${e.path}`),
    )
    .map((e) => ({ path: `${prefix}${e.path}`, sha: e.sha }));
}
/**
 * Read-only dependency inventory: fixed lockfile names at the repository root or one level deep
 * at an exact commit. Oversized files, symlinks and submodules are skipped, never followed.
 */
export async function readRepositoryLockfiles(
  transport: GithubAppTransport,
  project: { repository: RepositoryConfigurationInput | null },
  ref: string,
) {
  if (!project.repository)
    throw new DomainError("REPOSITORY_REQUIRED", "Bind a repository first", 409);
  const repository = RepositoryConfiguration.parse(project.repository);
  const sha = exactSha(ref);
  const rootEntries = await treeEntries(
    transport,
    repository,
    await commitTreeSha(transport, repository, sha),
  );
  const candidates = lockfileCandidates(rootEntries, "");
  for (const dir of rootEntries.filter((e) => e.type === "tree").slice(0, MAX_DIRECTORIES)) {
    if (dir.path === ".git") continue;
    const nested = await treeEntries(transport, repository, dir.sha);
    candidates.push(...lockfileCandidates(nested, `${dir.path}/`));
  }
  const files: { path: string; content: string }[] = [];
  for (const candidate of candidates.slice(0, MAX_LOCKFILES)) {
    const file = await readFileAt(transport, repository, candidate.path, sha);
    if (file.sha !== candidate.sha) return readError();
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
    } catch {
      throw new DomainError("GITHUB_CONTENT_REJECTED", "Lockfile is not UTF-8 text", 502);
    }
    files.push({ path: candidate.path, content });
  }
  return files;
}
/** Binds the read-only installation transport so callers only pass a project and exact ref. */
export function githubContentsReader(transport: GithubAppTransport) {
  return {
    readRepositoryLockfiles: (
      project: { repository: RepositoryConfigurationInput | null },
      ref: string,
    ) => readRepositoryLockfiles(transport, project, ref),
  };
}
