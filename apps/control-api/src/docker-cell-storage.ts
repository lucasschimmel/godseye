import { execFile } from "node:child_process";
import { chown, lstat, mkdir, readdir, realpath, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { DomainError } from "../../../packages/core/src/errors.js";
import { dockerOwnershipLabels } from "../../../packages/core/src/infra-docker-policy.js";
import type { DockerEngineTransport } from "../../../packages/core/src/infra-docker-transport.js";
import type { CompiledApplication } from "../../../packages/core/src/infra-policy.js";
import type { ProviderScope } from "../../../packages/core/src/infra-provider.js";
import { fingerprint } from "../../../packages/core/src/journal.js";

const exec = promisify(execFile);
export async function hostCommand(command: string, args: string[]) {
  const { stdout } = await exec(command, args, {
    env: { LANG: "C", PATH: "/usr/sbin:/usr/bin" },
    timeout: 10_000,
    maxBuffer: 512 * 1024,
  });
  return stdout.trim();
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Docker cell storage proof failed");
}
async function directory(path: string) {
  const result = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  check(!result || (result.isDirectory() && (await realpath(path)) === path));
  return result;
}

export class DockerCellStorage {
  constructor(
    private readonly docker: DockerEngineTransport,
    private readonly config: { quotaMount: string; targetId: string },
  ) {}

  private layout(scope: ProviderScope) {
    const root = join(this.config.quotaMount, "docker-apps");
    const parent = join(root, scope.allocationId);
    // Dedicated project-ID range. Existing XFS entries are checked before assignment.
    const id = 1_500_000_000 + Number.parseInt(scope.allocationId.slice(0, 7), 16);
    return { root, parent, path: join(parent, "data"), id };
  }

  private quota(command: string) {
    return hostCommand("/usr/sbin/xfs_quota", ["-x", "-c", command, this.config.quotaMount]);
  }

  async checkMount() {
    const mount = this.config.quotaMount;
    check((await realpath(mount)) === mount);
    check(
      (await hostCommand("/usr/bin/findmnt", ["-n", "-o", "TARGET,FSTYPE", "--target", mount])) ===
        `${mount} xfs`,
    );
    const status = await this.quota("state -p");
    check(/Accounting:\s+ON/.test(status) && /Enforcement:\s+ON/.test(status));
  }

  private async limits() {
    const report = await this.quota("report -p -b -N");
    return new Map(
      report.split("\n").flatMap((line) => {
        const match = /^#(\d+)\s+\d+\s+\d+\s+(\d+)\b/.exec(line);
        return match ? [[Number(match[1]), Number(match[2])]] : [];
      }),
    );
  }

  async inspect(scope: ProviderScope, manifest: CompiledApplication) {
    const volume = await this.docker.inspectCellVolume(manifest.names.data);
    const { parent, path, id } = this.layout(scope);
    await this.checkMount();
    if (!volume) {
      check(!(await directory(parent)) && ((await this.limits()).get(id) ?? 0) === 0);
      return null;
    }
    check(
      volume.Name === manifest.names.data &&
        volume.Driver === "local" &&
        fingerprint(volume.Labels) === fingerprint(dockerOwnershipLabels(scope)) &&
        fingerprint(volume.Options) === fingerprint({ o: "bind", type: "none", device: path }) &&
        (await directory(path))?.uid === 65532,
    );
    const attr = await hostCommand("/usr/sbin/xfs_io", ["-r", "-c", "stat", path]);
    check(Number(/fsxattr\.projid = (\d+)/.exec(attr)?.[1]) === id);
    const flags = Number(/fsxattr\.xflags = (0x[0-9a-f]+)/.exec(attr)?.[1]);
    check((flags & 0x00000200) !== 0); // FS_XFLAG_PROJINHERIT
    const quotaGiB = ((await this.limits()).get(id) ?? 0) / 1_048_576;
    check(quotaGiB === manifest.limits.dataGiB);
    return {
      id: scope.allocationId,
      targetId: this.config.targetId,
      enforced: true,
      quotaGiB,
      volumeName: volume.Name,
      evidence: `xfs:${fingerprint({ id, volume, quotaGiB })}`,
    };
  }

  async allocate(scope: ProviderScope, manifest: CompiledApplication) {
    const existing = await this.inspect(scope, manifest);
    if (existing) return existing;
    const { root, parent, path, id } = this.layout(scope);
    await this.checkMount();
    const ownedRoot = await directory(root);
    check(ownedRoot?.uid === 0 && !(ownedRoot.mode & 0o077));
    check(!(await this.limits()).has(id));
    await mkdir(parent, { mode: 0o700 });
    try {
      await mkdir(path, { mode: 0o700 });
      await chown(path, 65532, 65532);
      await this.quota(`project -s -p ${path} ${id}`);
      await this.quota(
        `limit -p bsoft=${manifest.limits.dataGiB}g bhard=${manifest.limits.dataGiB}g ${id}`,
      );
    } catch (error) {
      if (await directory(path)) await rmdir(path);
      await rmdir(parent);
      throw error;
    }
    // Once the Docker request has been dispatched, retain the quota on uncertainty.
    await this.docker.createCellVolume(scope, path);
    const observed = await this.inspect(scope, manifest);
    check(observed);
    return observed;
  }

  async assertEmpty(scope: ProviderScope, manifest: CompiledApplication) {
    check(await this.inspect(scope, manifest));
    if ((await readdir(this.layout(scope).path)).length !== 0)
      throw new DomainError(
        "CELL_DATA_RETAINED",
        "Cell data must be exported and removed separately",
        409,
      );
  }

  async releaseEmpty(scope: ProviderScope, manifest: CompiledApplication) {
    // Allocation release has already checked emptiness before removing any resources.
    // A later race is an uncertain partial release, even if rmdir refused the deletion.
    check(await this.inspect(scope, manifest));
    const { path, parent, id } = this.layout(scope);
    await this.docker.removeCellVolume(manifest.names.data);
    await rmdir(path);
    await rmdir(parent);
    await this.quota(`limit -p bsoft=0 bhard=0 ${id}`);
    check(((await this.limits()).get(id) ?? 0) === 0);
  }
}
