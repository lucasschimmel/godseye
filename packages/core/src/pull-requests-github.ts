import type { RepositoryConfigurationInput } from "@godseye/contracts";
import { z } from "zod";
import type { GithubWriteTransport } from "./delivery-github.js";
import { DomainError } from "./errors.js";
import {
  type GithubTreeEntryView,
  REGULAR_FILE_MODES,
  readFileAt,
  treeEntries,
} from "./github-contents.js";
import {
  encodeRepositoryPath,
  GITHUB_CONTENT_LIMITS,
  repositoryRoot,
} from "./github-contents-paths.js";
import {
  applyFilePatch,
  type FilePatch,
  type PatchFileMode,
  parseUnifiedDiff,
  patchRejected,
} from "./pull-requests-patch.js";

const Sha = z.string().regex(/^[a-f0-9]{40}$/);
const Ref = z.object({ ref: z.string(), object: z.object({ sha: Sha }) });
const Created = z.object({ sha: Sha });
const Pull = z.object({
  number: z.number().int().positive(),
  head: z.object({ ref: z.string(), repo: z.object({ id: z.number().int() }).nullable() }),
});
const unexpected = (): never => {
  throw new DomainError("GITHUB_UNAVAILABLE", "GitHub returned an unexpected response", 503);
};
export interface ChangedFile {
  path: string;
  mode: PatchFileMode;
  /** UTF-8 text of the new file, or null when the patch deletes it. */
  content: string | null;
}
/** Read-only branch lookup; returns the exact ref target or null when the branch is absent. */
export async function lookupBranch(
  t: GithubWriteTransport,
  repository: RepositoryConfigurationInput,
  branch: string,
) {
  const raw = await t.get(
    `${repositoryRoot(repository.fullName)}/git/matching-refs/heads/${encodeRepositoryPath(branch)}`,
    repository.installationId,
    "installation",
  );
  const refs = z.array(Ref).safeParse(raw);
  if (!refs.success) return unexpected();
  return refs.data.find((r) => r.ref === `refs/heads/${branch}`)?.object.sha ?? null;
}
/** Read-only pull-request lookup restricted to same-repository heads on the exact branch. */
export async function lookupPull(
  t: GithubWriteTransport,
  repository: RepositoryConfigurationInput,
  branch: string,
) {
  const owner = repository.fullName.split("/")[0] ?? "";
  const raw = await t.get(
    `${repositoryRoot(repository.fullName)}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all`,
    repository.installationId,
    "installation",
  );
  const pulls = z.array(Pull).safeParse(raw);
  if (!pulls.success) return unexpected();
  const found = pulls.data.find(
    (p) => p.head.ref === branch && p.head.repo?.id === repository.repositoryId,
  );
  return found ? found.number : null;
}
/** Fixed URL derived from the bound repository; remote-supplied links are never echoed. */
export function pullUrl(repository: RepositoryConfigurationInput, number: number) {
  return `https://github.com/${repository.fullName}/pull/${number}`;
}
async function entryAt(
  t: GithubWriteTransport,
  repository: RepositoryConfigurationInput,
  rootTree: string,
  path: string,
  cache: Map<string, GithubTreeEntryView[]>,
) {
  const segments = path.split("/");
  let tree: string | null = rootTree;
  let entry: GithubTreeEntryView | undefined;
  for (const [n, segment] of segments.entries()) {
    if (!tree) return null;
    const entries: GithubTreeEntryView[] =
      cache.get(tree) ?? (await treeEntries(t, repository, tree));
    cache.set(tree, entries);
    entry = entries.find((e) => e.path === segment);
    if (!entry) return null;
    if (n < segments.length - 1) {
      if (entry.type !== "tree") patchRejected("path crosses a non-directory");
      tree = entry.sha;
    }
  }
  return entry ?? null;
}
/**
 * Applies the retained patch to base files read at the exact source commit. Contents reads are
 * scoped to the touched paths of this approved operation only.
 */
export async function patchedFiles(
  t: GithubWriteTransport,
  repository: RepositoryConfigurationInput,
  baseSha: string,
  rootTree: string,
  patch: string,
) {
  const files = parseUnifiedDiff(patch);
  const scope = { contentPaths: new Set(files.map((f) => f.path)) };
  const cache = new Map<string, GithubTreeEntryView[]>();
  const changed: ChangedFile[] = [];
  for (const file of files) {
    const entry = await entryAt(t, repository, rootTree, file.path, cache);
    changed.push(await patchOne(t, repository, baseSha, file, entry, scope));
  }
  return changed;
}
async function patchOne(
  t: GithubWriteTransport,
  repository: RepositoryConfigurationInput,
  baseSha: string,
  file: FilePatch,
  entry: GithubTreeEntryView | null,
  scope: { contentPaths: ReadonlySet<string> },
): Promise<ChangedFile> {
  if (file.kind === "add") {
    if (entry) patchRejected("new file already exists");
    return { path: file.path, mode: file.mode ?? "100644", content: applyFilePatch(file, null) };
  }
  if (entry?.type !== "blob" || !(REGULAR_FILE_MODES as readonly string[]).includes(entry.mode))
    patchRejected("base is not a regular file");
  const mode = entry.mode as PatchFileMode;
  if ((file.mode && file.mode !== mode) || (file.oldBlob && !entry.sha.startsWith(file.oldBlob)))
    patchRejected("base identity differs");
  const base = await readFileAt(t, repository, file.path, baseSha, scope);
  if (base.sha !== entry.sha) patchRejected("base identity differs");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(base.bytes);
  } catch {
    return patchRejected("binary base file");
  }
  const content = applyFilePatch(file, text);
  if (content !== null && Buffer.byteLength(content) > GITHUB_CONTENT_LIMITS.maxFileBytes)
    patchRejected("result exceeds 5 MiB");
  return { path: file.path, mode, content };
}
/** Creates unreferenced Git objects only; nothing is visible until a new ref is created. */
export async function createCommit(
  t: GithubWriteTransport,
  repository: RepositoryConfigurationInput,
  baseSha: string,
  rootTree: string,
  changed: ChangedFile[],
  message: string,
) {
  const root = repositoryRoot(repository.fullName),
    id = repository.installationId;
  const entries: { path: string; mode: string; type: "blob"; sha: string | null }[] = [];
  for (const file of changed) {
    if (file.content === null) {
      entries.push({ path: file.path, mode: file.mode, type: "blob", sha: null });
      continue;
    }
    const blob = Created.safeParse(
      await t.post(
        `${root}/git/blobs`,
        { content: Buffer.from(file.content, "utf8").toString("base64"), encoding: "base64" },
        id,
      ),
    );
    if (!blob.success) return unexpected();
    entries.push({ path: file.path, mode: file.mode, type: "blob", sha: blob.data.sha });
  }
  const tree = Created.safeParse(
    await t.post(`${root}/git/trees`, { base_tree: rootTree, tree: entries }, id),
  );
  if (!tree.success) return unexpected();
  const commit = Created.safeParse(
    await t.post(`${root}/git/commits`, { message, tree: tree.data.sha, parents: [baseSha] }, id),
  );
  if (!commit.success) return unexpected();
  return commit.data.sha;
}
/** Creates a new branch only; GitHub refuses (422) when the ref already exists. */
export async function createBranch(
  t: GithubWriteTransport,
  repository: RepositoryConfigurationInput,
  branch: string,
  commitSha: string,
) {
  const ref = Ref.safeParse(
    await t.post(
      `${repositoryRoot(repository.fullName)}/git/refs`,
      { ref: `refs/heads/${branch}`, sha: commitSha },
      repository.installationId,
    ),
  );
  if (!ref.success || ref.data.object.sha !== commitSha) return unexpected();
}
/** Opens a pull request against the configured base branch; never merges. */
export async function createPull(
  t: GithubWriteTransport,
  repository: RepositoryConfigurationInput,
  branch: string,
  title: string,
  body: string,
) {
  const pull = z
    .object({ number: z.number().int().positive() })
    .safeParse(
      await t.post(
        `${repositoryRoot(repository.fullName)}/pulls`,
        { title, body, head: branch, base: repository.branch, draft: false },
        repository.installationId,
      ),
    );
  if (!pull.success) return unexpected();
  return pull.data.number;
}
