import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApplicationWorkload, InfrastructureProviderBinding } from "@godseye/contracts";
import { z } from "zod";
import {
  dockerOwnershipLabels,
  ISOLATED_BRIDGE_OPTIONS,
} from "../../../packages/core/src/infra-docker-policy.js";
import {
  DockerCellCreateRequest,
  DockerHelperRequest,
  type DockerHelperRequestInput,
} from "../../../packages/core/src/infra-docker-rpc.js";
import type { DockerEngineTransport } from "../../../packages/core/src/infra-docker-transport.js";
import { parsePrivateSubnet } from "../../../packages/core/src/infra-network.js";
import {
  type CompiledApplication,
  compileApplication,
} from "../../../packages/core/src/infra-policy.js";
import type { ProviderScope } from "../../../packages/core/src/infra-provider.js";
import { fingerprint } from "../../../packages/core/src/journal.js";
import { type DockerCellStorage, hostCommand } from "./docker-cell-storage.js";

export const DockerHelperHost = z
  .object({
    binding: InfrastructureProviderBinding,
    stateDirectory: z.string().regex(/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/),
    quotaMount: z.string().regex(/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/),
    maxCellDataGiB: z.number().int().min(1).max(64),
    ipv4Pool: z.string().max(32),
    ipv6Pool: z.string().max(64),
    allowedImages: z.array(ApplicationWorkload.shape.image).min(1).max(128),
  })
  .strict();
type Host = z.infer<typeof DockerHelperHost>;
const ResourceId = z.uuid();

function requireAllowed(condition: unknown): asserts condition {
  if (!condition) throw new Error("Docker cell helper policy refused the operation");
}

function contained(pool: string, subnet: string) {
  const parent = parsePrivateSubnet(pool);
  const child = parsePrivateSubnet(subnet);
  return (
    parent.family === child.family && parent.network <= child.network && parent.end >= child.end
  );
}

export class DockerCellHelper {
  constructor(
    private readonly host: Host,
    private readonly transport: DockerEngineTransport,
    private readonly storage: Pick<
      DockerCellStorage,
      "inspect" | "allocate" | "assertEmpty" | "releaseEmpty"
    >,
    private readonly probe: () => Promise<unknown>,
  ) {}

  private async stateFile(id: string) {
    const directory = await lstat(this.host.stateDirectory);
    requireAllowed(directory.isDirectory() && directory.uid === 0 && !(directory.mode & 0o077));
    return join(this.host.stateDirectory, `${ResourceId.parse(id)}.json`);
  }

  private assertManifest(scope: ProviderScope, manifest: CompiledApplication) {
    const computed = compileApplication(
      { image: manifest.image, artifactDigest: manifest.artifactDigest, ...manifest.limits },
      {
        allocationId: scope.allocationId,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
        ipv4Subnet: manifest.network.ipv4Subnet,
        ipv6Subnet: manifest.network.ipv6Subnet,
        providerBinding: this.host.binding,
      },
    );
    requireAllowed(
      computed.ownership === scope.ownership &&
        fingerprint(computed) === scope.manifestHash &&
        fingerprint(manifest) === scope.manifestHash &&
        contained(this.host.ipv4Pool, manifest.network.ipv4Subnet) &&
        contained(this.host.ipv6Pool, manifest.network.ipv6Subnet) &&
        manifest.limits.dataGiB <= this.host.maxCellDataGiB &&
        this.host.allowedImages.includes(manifest.image),
    );
    return computed;
  }

  private async recorded(id: string) {
    const input = DockerCellCreateRequest.parse(
      JSON.parse(await readFile(await this.stateFile(id), "utf8")),
    );
    requireAllowed(input.scope.allocationId === id);
    return { ...input, manifest: this.assertManifest(input.scope, input.manifest) };
  }

  private async record(scope: ProviderScope, manifest: CompiledApplication) {
    const file = await this.stateFile(scope.allocationId);
    const request = { operation: "network.create", scope, manifest };
    try {
      await writeFile(file, JSON.stringify(request), { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      requireAllowed(fingerprint(await this.recorded(scope.allocationId)) === fingerprint(request));
    }
  }

  private async ownedNetwork(actual: Awaited<ReturnType<DockerEngineTransport["inspectNetwork"]>>) {
    if (!actual) return null;
    const { scope, manifest } = await this.recorded(actual.Labels["gse.allocation"] ?? "");
    requireAllowed(
      actual.Name === manifest.names.network &&
        actual.Driver === "bridge" &&
        actual.Internal &&
        actual.EnableIPv6 &&
        Object.entries(ISOLATED_BRIDGE_OPTIONS).every(
          ([key, mode]) => actual.Options[key] === mode,
        ) &&
        fingerprint(actual.Labels) === fingerprint(dockerOwnershipLabels(scope)) &&
        fingerprint(actual.IPAM.Config.map((item) => item.Subnet).sort()) ===
          fingerprint([manifest.network.ipv4Subnet, manifest.network.ipv6Subnet].sort()),
    );
    return { actual, scope, manifest };
  }

  private async ownedSandbox(actual: Awaited<ReturnType<DockerEngineTransport["inspectSandbox"]>>) {
    if (!actual) return null;
    const { scope, manifest } = await this.recorded(actual.Config.Labels["gse.allocation"] ?? "");
    requireAllowed(
      actual.Name === `/${manifest.names.sandbox}` &&
        actual.Config.Image === manifest.image &&
        fingerprint(actual.Config.Labels) === fingerprint(dockerOwnershipLabels(scope)),
    );
    return { actual, scope, manifest };
  }

  private async start(id: string) {
    const sandbox = await this.ownedSandbox(await this.transport.inspectSandbox(id));
    requireAllowed(sandbox && sandbox.actual.Id === id && !sandbox.actual.State.Running);
    const { actual, scope, manifest } = sandbox;
    const host = actual.HostConfig;
    const network = await this.ownedNetwork(await this.transport.inspectNetwork(host.NetworkMode));
    requireAllowed(
      network &&
        fingerprint(network.scope) === fingerprint(scope) &&
        host.Runtime === "runsc" &&
        !host.Privileged &&
        host.ReadonlyRootfs &&
        actual.Config.User === manifest.user &&
        actual.Mounts.length === 1 &&
        actual.Mounts[0]?.Type === "volume" &&
        actual.Mounts[0]?.Name === manifest.names.data &&
        actual.Mounts[0]?.Destination === "/data" &&
        actual.Mounts[0]?.RW,
    );
    requireAllowed(await this.storage.inspect(scope, manifest));
    await this.transport.startSandbox(id);
  }

  private async release(requested: ProviderScope) {
    const { scope, manifest } = await this.recorded(requested.allocationId);
    requireAllowed(fingerprint(scope) === fingerprint(requested));
    const [box, net] = await Promise.all([
      this.ownedSandbox(await this.transport.findSandboxByName(manifest.names.sandbox)),
      this.ownedNetwork(await this.transport.findNetworkByName(manifest.names.network)),
    ]);
    requireAllowed(
      !box || (fingerprint(box.scope) === fingerprint(scope) && !box.actual.State.Running),
    );
    requireAllowed(!net || fingerprint(net.scope) === fingerprint(scope));
    await this.storage.assertEmpty(scope, manifest);
    if (box) await this.transport.removeSandbox(box.actual.Id);
    if (net) await this.transport.removeNetwork(net.actual.Id);
    await this.storage.releaseEmpty(scope, manifest);
    requireAllowed(
      !(await this.transport.findSandboxByName(manifest.names.sandbox)) &&
        !(await this.transport.findNetworkByName(manifest.names.network)) &&
        !(await this.transport.inspectCellVolume(manifest.names.data)),
    );
  }

  async execute(input: unknown): Promise<unknown> {
    const request = DockerHelperRequest.parse(input);
    switch (request.operation) {
      case "host.probe":
        return this.probe();
      case "allocation.release":
        return this.release(request.scope);
      case "image.inspect":
        requireAllowed(this.host.allowedImages.includes(request.image));
        return this.transport.inspectImage(request.image);
      case "network.create": {
        const manifest = this.assertManifest(request.scope, request.manifest);
        await this.record(request.scope, manifest);
        return this.transport.createCellNetwork(request.scope, manifest);
      }
      case "quota.allocate": {
        const { scope, manifest } = await this.recorded(request.scope.allocationId);
        requireAllowed(
          fingerprint(request.scope) === fingerprint(scope) &&
            request.quotaGiB === manifest.limits.dataGiB,
        );
        return this.storage.allocate(scope, manifest);
      }
      case "quota.inspect": {
        const reference = await this.recorded(request.allocationId).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw error;
          },
        );
        return reference ? this.storage.inspect(reference.scope, reference.manifest) : null;
      }
      case "network.prove": {
        const current = await this.ownedNetwork(await this.transport.inspectNetwork(request.id));
        requireAllowed(current && current.actual.Id === request.id);
        const bridge = `br-${request.id.slice(0, 12)}`;
        const [ipv4, ipv6] = await Promise.all([
          hostCommand("/usr/sbin/ip", ["-o", "-4", "address", "show", "dev", bridge]),
          hostCommand("/usr/sbin/ip", [
            "-o",
            "-6",
            "address",
            "show",
            "dev",
            bridge,
            "scope",
            "global",
          ]),
        ]);
        // Both-family forwarding policy is independently qualified by the host A/B receipt.
        await this.probe();
        requireAllowed(!ipv4 && !ipv6);
        return {
          targetId: this.host.binding.targetId,
          ipv4HostDenied: true,
          ipv6HostDenied: true,
          ipv4ForwardDenied: true,
          ipv6ForwardDenied: true,
          evidence: `isolated-bridge:${request.id}`,
        };
      }
      case "sandbox.create": {
        const manifest = this.assertManifest(request.scope, request.manifest);
        const network = await this.ownedNetwork(
          await this.transport.inspectNetwork(request.networkId),
        );
        requireAllowed(
          network?.actual.Id === request.networkId &&
            fingerprint(network.scope) === fingerprint(request.scope) &&
            request.volume === manifest.names.data,
        );
        requireAllowed(await this.storage.inspect(request.scope, manifest));
        return this.transport.createCellSandbox(
          request.scope,
          manifest,
          request.networkId,
          request.volume,
        );
      }
      default:
        return this.existing(request);
    }
  }

  private async existing(
    request: Extract<DockerHelperRequestInput, { id: string } | { name: string }>,
  ) {
    switch (request.operation) {
      case "network.find":
        return (
          (await this.ownedNetwork(await this.transport.findNetworkByName(request.name)))?.actual ??
          null
        );
      case "sandbox.find":
        return (
          (await this.ownedSandbox(await this.transport.findSandboxByName(request.name)))?.actual ??
          null
        );
    }
    if (!("id" in request)) throw new Error("Docker cell helper policy refused the operation");
    if (request.operation === "sandbox.start") return this.start(request.id);
    if (request.operation === "network.inspect") {
      const resource = await this.ownedNetwork(await this.transport.inspectNetwork(request.id));
      requireAllowed(!resource || resource.actual.Id === request.id);
      return resource?.actual ?? null;
    }
    const resource = await this.ownedSandbox(await this.transport.inspectSandbox(request.id));
    requireAllowed(!resource || resource.actual.Id === request.id);
    if (request.operation === "sandbox.inspect") return resource?.actual ?? null;
    if (!resource) return;
    if (request.operation === "sandbox.stop" && resource.actual.State.Running)
      return this.transport.stopSandbox(request.id);
  }
}
