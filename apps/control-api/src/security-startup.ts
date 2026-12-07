import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { RepositoryConfigurationInput, SubmitInventoryInput } from "@godseye/contracts";
import {
  createSecurityFeeds,
  type GithubAppTransport,
  inventoryFormatFor,
  parseInventoryDocument,
  readRepositoryLockfiles,
  type SecurityFeeds,
} from "@godseye/core";
import { z } from "zod";

/** Lockfiles of the platform's own checkout inventoried by the `inventory-refresh` watch. */
const PLATFORM_LOCKFILES = ["bun.lock"] as const;
/** Python lock of the pinned Hermes runtime, when the checkout carries one. */
const OPTIONAL_LOCKFILES = ["requirements.txt"] as const;

/** Project repositories inventoried through the GitHub App's read-only installation token. */
export interface RepositoryInventorySource {
  transport: GithubAppTransport;
  listProjects(): Promise<{ id: string; repository: RepositoryConfigurationInput | null }[]>;
  report?(summary: { projects: number; failed: number; submissions: number }): void;
}
export interface SecurityStartup {
  feeds?: SecurityFeeds;
  inventoryCollectors: Array<() => Promise<SubmitInventoryInput[]>>;
}

/**
 * Public vulnerability feeds are reached only in server mode, or locally when explicitly enabled
 * (`GODSEYE_SECURITY_FEEDS=on`); `off` disables them everywhere. Without feeds the knowledge plane
 * still matches against advisories already stored.
 */
export async function securityStartupOptions(
  mode: string,
  env: NodeJS.ProcessEnv = process.env,
  repositories?: RepositoryInventorySource,
): Promise<SecurityStartup> {
  const setting = env.GODSEYE_SECURITY_FEEDS?.trim().toLowerCase();
  const enabled = setting === "on" || (setting !== "off" && mode === "server");
  const feeds = enabled
    ? createSecurityFeeds({ nvdApiKey: await optionalSecret(env.GODSEYE_NVD_API_KEY_FILE) })
    : undefined;
  const root = resolve(env.GODSEYE_PLATFORM_ROOT ?? process.cwd());
  const inventoryCollectors: SecurityStartup["inventoryCollectors"] = [
    () => platformInventory(root, env),
  ];
  if (repositories) inventoryCollectors.push(() => repositoryInventory(repositories));
  return { feeds, inventoryCollectors };
}

async function optionalSecret(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  const value = (await readFile(path, "utf8")).trim();
  return value || undefined;
}

/** The platform's own dependencies as one `platform:` asset per lockfile found at the root. */
export async function platformInventory(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SubmitInventoryInput[]> {
  const reference = (env.GODSEYE_PLATFORM_COMMIT ?? "").trim() || "working-tree";
  const submissions: SubmitInventoryInput[] = [];
  for (const name of [...PLATFORM_LOCKFILES, ...OPTIONAL_LOCKFILES]) {
    const text = await readFile(join(root, name), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const format = inventoryFormatFor(name);
    if (text === null || !format) continue;
    submissions.push({
      asset: {
        key: `platform:godseye/${name}`,
        kind: "platform",
        label: `G.O.D.S.E.Y.E (${name})`,
        exposure: "private",
      },
      source: "lockfile",
      reference: reference.slice(0, 200),
      components: parseInventoryDocument(format, text),
    });
  }
  return submissions;
}

const BranchHead = z.object({
  ref: z.string(),
  object: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }),
});
async function branchHead(transport: GithubAppTransport, repository: RepositoryConfigurationInput) {
  const root = `/repos/${repository.fullName.split("/").map(encodeURIComponent).join("/")}`;
  const head = BranchHead.parse(
    await transport.get(
      `${root}/git/ref/heads/${repository.branch.split("/").map(encodeURIComponent).join("/")}`,
      repository.installationId,
      "installation",
    ),
  );
  if (head.ref !== `refs/heads/${repository.branch}`) throw new Error("Branch head differs");
  return head.object.sha;
}
async function projectInventory(
  transport: GithubAppTransport,
  project: { id: string; repository: RepositoryConfigurationInput },
) {
  const sha = await branchHead(transport, project.repository);
  const submissions: SubmitInventoryInput[] = [];
  for (const file of await readRepositoryLockfiles(transport, project, sha)) {
    const format = inventoryFormatFor(file.path);
    if (!format) continue;
    submissions.push({
      asset: {
        key: `repository:${project.repository.fullName}/${file.path}`,
        kind: "repository",
        label: `${project.repository.fullName} (${file.path})`.slice(0, 120),
        projectId: project.id,
        environmentId: null,
        exposure: "unknown",
      },
      source: "lockfile",
      reference: sha,
      components: parseInventoryDocument(format, file.content),
    });
  }
  return submissions;
}
/**
 * Lockfiles of every project repository at its configured branch head. One project's failure is
 * counted and reported without remote text; it never stops the other projects.
 */
export async function repositoryInventory(
  source: RepositoryInventorySource,
): Promise<SubmitInventoryInput[]> {
  const projects = (await source.listProjects()).filter(
    (p): p is { id: string; repository: RepositoryConfigurationInput } => p.repository !== null,
  );
  const submissions: SubmitInventoryInput[] = [];
  let failed = 0;
  for (const project of projects) {
    try {
      submissions.push(...(await projectInventory(source.transport, project)));
    } catch (error) {
      failed++;
      if (!(error instanceof Error)) throw error;
    }
  }
  const summary = { projects: projects.length, failed, submissions: submissions.length };
  if (source.report) source.report(summary);
  else if (failed)
    console.warn(
      `Repository inventory: ${failed} of ${projects.length} project repositories could not be read`,
    );
  return submissions;
}
