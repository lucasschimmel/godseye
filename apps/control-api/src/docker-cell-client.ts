import { InfrastructureObservation, InfrastructureProviderBinding } from "@godseye/contracts";
import { z } from "zod";
import { DomainError } from "../../../packages/core/src/errors.js";
import { DockerInfrastructureProvider } from "../../../packages/core/src/infra-docker-provider.js";
import type { DockerHelperRequestInput } from "../../../packages/core/src/infra-docker-rpc.js";
import {
  DockerEngineTransport,
  DockerImageInspection,
  DockerNetworkInspection,
  DockerSandboxInspection,
} from "../../../packages/core/src/infra-docker-transport.js";
import type { CompiledApplication } from "../../../packages/core/src/infra-policy.js";
import type { ProviderScope } from "../../../packages/core/src/infra-provider.js";
import { fingerprint } from "../../../packages/core/src/journal.js";
import { type HelperTransport, UnixSocketHelperTransport } from "./cell-host-process.js";
import { readPrivateJson } from "./private-json.js";

const Binding = z
  .object({
    provider: InfrastructureProviderBinding,
    socketPath: z.string().regex(/^\/run\/godseye-docker-cell-helper(?:-[A-Za-z0-9_-]+)?\.sock$/),
  })
  .strict();
const EngineId = z.string().regex(/^[a-f0-9]{64}$/);
const Reply = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.unknown() }).strict(),
  z
    .object({ ok: z.literal(false), code: z.enum(["CELL_DATA_RETAINED", "HELPER_UNAVAILABLE"]) })
    .strict(),
]);
const QuotaProof = z
  .object({
    id: z.uuid(),
    targetId: z.uuid(),
    enforced: z.literal(true),
    quotaGiB: z.number().int().positive(),
    volumeName: z.string().regex(/^gse-[a-f0-9-]{36}-data$/),
    evidence: z.string().min(1).max(256),
  })
  .strict();
const FirewallProof = z
  .object({
    targetId: z.uuid(),
    ipv4HostDenied: z.literal(true),
    ipv6HostDenied: z.literal(true),
    ipv4ForwardDenied: z.literal(true),
    ipv6ForwardDenied: z.literal(true),
    evidence: z.string().min(1).max(256),
  })
  .strict();
const HostProbe = z
  .object({
    observation: InfrastructureObservation,
    evidence: z.string().min(1).max(256),
    defaultSeccompDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();

class DockerHelperEngine extends DockerEngineTransport {
  constructor(
    socket: string,
    private readonly helper: HelperTransport,
  ) {
    super({ socketPath: socket });
  }
  async invoke<T>(request: DockerHelperRequestInput, schema: z.ZodType<T>): Promise<T> {
    const result = Reply.parse(JSON.parse(await this.helper.exchange(JSON.stringify(request))));
    if (!result.ok)
      throw new DomainError(
        result.code,
        "The restricted Docker helper refused or could not confirm the operation",
        result.code === "CELL_DATA_RETAINED" ? 409 : 503,
      );
    return schema.parse(result.value);
  }
  override createCellNetwork(scope: ProviderScope, manifest: CompiledApplication) {
    return this.invoke({ operation: "network.create", scope, manifest }, EngineId);
  }
  override createCellSandbox(
    scope: ProviderScope,
    manifest: CompiledApplication,
    networkId: string,
    volume: string,
  ) {
    return this.invoke(
      { operation: "sandbox.create", scope, manifest, networkId, volume },
      EngineId,
    );
  }
  override inspectImage(image: string) {
    return this.invoke({ operation: "image.inspect", image }, DockerImageInspection.nullable());
  }
  override inspectNetwork(id: string) {
    return this.invoke({ operation: "network.inspect", id }, DockerNetworkInspection.nullable());
  }
  override findNetworkByName(name: string) {
    return this.invoke({ operation: "network.find", name }, DockerNetworkInspection.nullable());
  }
  override inspectSandbox(id: string) {
    return this.invoke({ operation: "sandbox.inspect", id }, DockerSandboxInspection.nullable());
  }
  override findSandboxByName(name: string) {
    return this.invoke({ operation: "sandbox.find", name }, DockerSandboxInspection.nullable());
  }
  override async startSandbox(id: string) {
    await this.invoke({ operation: "sandbox.start", id }, z.null());
  }
  override async stopSandbox(id: string) {
    await this.invoke({ operation: "sandbox.stop", id }, z.null());
  }
  override async releaseCell(scope: ProviderScope) {
    await this.invoke({ operation: "allocation.release", scope }, z.null());
  }
}

export async function configuredDockerCells(env: NodeJS.ProcessEnv) {
  const file = env.GODSEYE_DOCKER_CELLS_FILE;
  if (!file) return undefined;
  const binding = Binding.parse(readPrivateJson(file));
  const { targetId, version } = binding.provider;
  const engine = new DockerHelperEngine(
    binding.socketPath,
    new UnixSocketHelperTransport(binding.socketPath, 30_000),
  );
  let last: z.infer<typeof HostProbe> | undefined;
  const probe = async (force = false) => {
    if (!force && last && Date.parse(last.observation.expiresAt) - Date.now() > 15_000) return last;
    last = undefined;
    const result = await engine.invoke({ operation: "host.probe" }, HostProbe);
    if (fingerprint(result.observation.providerBinding) !== fingerprint(binding.provider))
      throw new Error("Docker helper target differs from its private binding");
    last = result;
    return result;
  };
  const evidence = async () => {
    const result = await probe();
    return {
      targetId,
      version,
      backend: "docker-cell-helper",
      evidence: result.evidence,
      expiresAt: result.observation.expiresAt,
    };
  };
  const network = (id: string) => engine.invoke({ operation: "network.prove", id }, FirewallProof);
  const inspectQuota = (scope: ProviderScope, allocationId: string) => {
    if (allocationId !== scope.allocationId) throw new Error("Foreign Docker quota id");
    return engine.invoke({ operation: "quota.inspect", allocationId }, QuotaProof.nullable());
  };
  const provider = new DockerInfrastructureProvider(
    engine,
    {
      quota: {
        qualification: evidence,
        allocate: (scope, quotaGiB) =>
          engine.invoke({ operation: "quota.allocate", scope, quotaGiB }, QuotaProof),
        inspect: inspectQuota,
        lookup: (scope, volumeName) => {
          if (volumeName !== `gse-${scope.allocationId}-data`)
            throw new Error("Foreign Docker volume name");
          return inspectQuota(scope, scope.allocationId);
        },
      },
      firewall: {
        qualification: async () => ({
          ...(await evidence()),
          ipv4HostDenied: true,
          ipv6HostDenied: true,
          ipv4ForwardDenied: true,
          ipv6ForwardDenied: true,
        }),
        enforce: async (_scope, id) => {
          await network(id);
        },
        inspect: (_scope, id) => network(id),
      },
      runtime: {
        inspect: async () => ({
          ...(await evidence()),
          runtime: "runsc",
          platform: "systrap",
          limitsEnforced: true,
          defaultSeccompDigest: (await probe()).defaultSeccompDigest,
        }),
      },
    },
    undefined,
    { targetId, version },
  );
  try {
    await provider.qualify();
  } catch {
    console.warn(
      "Docker cell admission stays unavailable until the restricted helper is qualified",
    );
  }
  return {
    provider,
    collector: {
      async collect() {
        const { observation } = await probe(true);
        await provider.qualify();
        return observation;
      },
    },
  };
}
