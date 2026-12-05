import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LocalApplicationOptions } from "@godseye/app-backend";
import { DATABASE_ROLES } from "@godseye/contracts";
import { z } from "zod";
import { backupScheduleDetector } from "../../../packages/core/src/backup-schedule.js";
import {
  type CellHost,
  type CellHostConfigInput,
  type CellHostExecutor,
  parseCellHost,
  parseEnv,
  readCellFile,
} from "../../../packages/core/src/cell-host.js";
import type { CompiledDatabaseProfile } from "../../../packages/core/src/database-policy.js";
import {
  createDatabaseMaterial,
  type DatabaseMaterial,
} from "../../../packages/core/src/database-postgres.js";
import type {
  DatabaseMaterialDelivery,
  DatabaseProviderScope,
} from "../../../packages/core/src/database-provider.js";
import { ManagedPostgresProvider } from "../../../packages/core/src/database-provider.js";
import {
  hostQualification,
  ServerPostgresTransport,
} from "../../../packages/core/src/database-server-transport.js";
import type { RecoveryRepositoryMaterial } from "../../../packages/core/src/recovery-pgbackrest-provider.js";
import { ManagedPgBackRestProvider } from "../../../packages/core/src/recovery-pgbackrest-provider.js";
import type { RecoveryScope } from "../../../packages/core/src/recovery-provider.js";
import { ServerPgBackRestTransport } from "../../../packages/core/src/recovery-server-transport.js";
import { HelperSocketExecutor, UnixSocketHelperTransport } from "./cell-host-process.js";
import { privateDirectory } from "./identity/runtime.js";
import { readPrivateJson } from "./private-json.js";

const Binding = z
  .object({
    providerId: z.string().min(1).max(64),
    targetId: z.string().uuid(),
    generation: z.string().min(1).max(64),
    version: z.string().min(1).max(64).default("postgresql-18/pgbackrest-2.60"),
    /** Interim private file store for generated role and repository material (0700/0600). */
    secretsDirectory: z.string().regex(/^\/[A-Za-z0-9_./-]+$/),
    host: z.record(z.string(), z.unknown()),
  })
  .strict();
const DisposableRepositoryBinding = z
  .object({
    projectId: z.uuid(),
    environmentId: z.uuid(),
    quotaGiB: z.number().int().min(1).max(8),
  })
  .strict();

export function cellRepositoryHost(
  host: CellHost,
  binding: z.infer<typeof DisposableRepositoryBinding> | undefined,
  scope: { projectId: string; environmentId: string },
): CellHost {
  if (binding?.projectId !== scope.projectId || binding.environmentId !== scope.environmentId)
    return host;
  return { ...host, s3Repository: undefined, repositoryQuotaGiB: binding.quotaGiB };
}

const key = (value: string) => {
  z.string().uuid().parse(value);
  return value;
};
/** Generated once per cell and persisted privately; the production path is the OpenBao broker. */
export class FileDatabaseMaterial implements DatabaseMaterialDelivery {
  constructor(private readonly directory: string) {}
  async withMaterial(
    scope: DatabaseProviderScope,
    roles: readonly (typeof DATABASE_ROLES)[number][],
    consume: (material: DatabaseMaterial) => Promise<void>,
    assertDispatch: () => Promise<void>,
  ) {
    if (roles.length !== DATABASE_ROLES.length) throw new Error("Incomplete role material request");
    const folder = join(this.directory, key(scope.allocationId));
    await privateDirectory(folder);
    const file = join(folder, "roles.json");
    await assertDispatch();
    let material: DatabaseMaterial;
    try {
      material = JSON.parse(await readFile(file, "utf8")) as DatabaseMaterial;
    } catch {
      material = createDatabaseMaterial();
      await writeFile(file, JSON.stringify(material), { mode: 0o600, flag: "wx" });
    }
    await consume(material);
  }
}
export async function repositoryPassphrase(directory: string, allocationId: string) {
  const folder = join(directory, key(allocationId));
  await privateDirectory(folder);
  const file = join(folder, "repository.pass");
  try {
    return (await readFile(file, "utf8")).trim();
  } catch {
    const value = randomBytes(32).toString("base64url");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(file, value, { mode: 0o600, flag: "wx" });
    await chmod(file, 0o600);
    return value;
  }
}
class FileRepositoryMaterial implements RecoveryRepositoryMaterial {
  constructor(private readonly directory: string) {}
  async withMaterial(
    scope: RecoveryScope,
    consume: (passphrase: string) => Promise<void>,
    gate: () => Promise<void>,
  ) {
    await gate();
    await consume(await repositoryPassphrase(this.directory, scope.sourceAllocationId));
  }
  withInspectionMaterial = this.withMaterial.bind(this);
}
/**
 * Optional private composition. Without `GODSEYE_PG_CELLS_FILE` (a 0600 JSON binding) nothing is
 * constructed and database execution, recovery and the backup schedule stay `unconfigured`. With
 * it, the database provider is qualified only by a live host probe; recovery stays unqualified until
 * an independent per-scope attestation exists, so no production recovery path opens by accident.
 */
export function configuredCellProviders(
  env: NodeJS.ProcessEnv = process.env,
  injectedExecutor?: CellHostExecutor,
) {
  const file = env.GODSEYE_PG_CELLS_FILE;
  if (!file) return undefined;
  const binding = Binding.parse(readPrivateJson(file));
  const host = parseCellHost(binding.host as CellHostConfigInput);
  const localFile = env.GODSEYE_DISPOSABLE_PGBACKREST_FILE;
  const localRepository = localFile
    ? DisposableRepositoryBinding.parse(readPrivateJson(localFile))
    : undefined;
  const hostForScope = (scope: { projectId: string; environmentId: string }) =>
    cellRepositoryHost(host, localRepository, scope);
  const executor =
    injectedExecutor ?? new HelperSocketExecutor(new UnixSocketHelperTransport(host.helperSocket));
  const provider = {
    providerId: binding.providerId,
    targetId: binding.targetId,
    version: binding.version,
    generation: binding.generation,
  };
  const archiveCipher = (scope: DatabaseProviderScope) =>
    repositoryPassphrase(binding.secretsDirectory, scope.allocationId);
  const databaseTransport = new ServerPostgresTransport({
    host,
    hostForScope,
    executor,
    archiveCipher,
  });
  const material = new FileDatabaseMaterial(binding.secretsDirectory);
  return {
    databaseProvider: new ManagedPostgresProvider(
      provider,
      databaseTransport,
      material,
      hostQualification(host, executor, provider),
    ),
    recoveryProvider: new ManagedPgBackRestProvider(
      provider,
      new ServerPgBackRestTransport(host, executor, (scope) =>
        hostForScope({ projectId: scope.projectId, environmentId: scope.sourceEnvironmentId }),
      ),
      new FileRepositoryMaterial(binding.secretsDirectory),
      async () => null,
    ),
    backupSchedule: backupScheduleDetector({ executor }),
    async applicationPostgres(
      scope: DatabaseProviderScope,
      profile: CompiledDatabaseProfile,
    ): Promise<NonNullable<LocalApplicationOptions["postgres"]>> {
      if (
        scope.allocationId !== profile.allocationId ||
        scope.projectId !== profile.projectId ||
        scope.environmentId !== profile.environmentId
      )
        throw new Error("Application database profile differs from its verified allocation");
      const info = parseEnv(await readCellFile(executor, scope.allocationId, "cell-env"));
      const port = Number(info.PORT);
      if (
        info.PROJECT !== scope.projectId ||
        info.ENVIRONMENT !== scope.environmentId ||
        info.CONFIGURATION_HASH !== profile.configurationHash ||
        !Number.isInteger(port) ||
        port < 1024 ||
        port > 65535
      )
        throw new Error("Application database endpoint is unverified");
      const ca = await readCellFile(executor, scope.allocationId, "tls-ca");
      if (!ca) throw new Error("Application database TLS authority is unavailable");
      let result: LocalApplicationOptions["postgres"];
      await material.withMaterial(
        scope,
        DATABASE_ROLES,
        async (roles) => {
          const url = (role: "api" | "migration") => {
            const address = host.bindAddress.includes(":")
              ? `[${host.bindAddress}]`
              : host.bindAddress;
            const url = new URL(`postgresql://${address}:${port}/${profile.applicationDatabase}`);
            url.username = profile.roles[role].name;
            url.password = roles[role];
            return url.toString();
          };
          result = {
            databaseUrl: url("api"),
            migrationDatabaseUrl: url("migration"),
            tls: { ca, servername: host.servername },
          };
        },
        async () => undefined,
      );
      if (!result) throw new Error("Application database material is unavailable");
      return result;
    },
  };
}
