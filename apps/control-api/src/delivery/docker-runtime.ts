import type { DeliveryArtifactView } from "@godseye/contracts";
import type { DeliveryManifest, DeliveryScope, DeploymentInspection } from "@godseye/core";
import { z } from "zod";
import { imageName } from "./build-backend.js";
import {
  caddyUpstreams,
  parseRoute,
  type RouteStore,
  reloadCaddy,
  renderRoute,
} from "./caddy-routes.js";
import type { CommandRunner } from "./command-runner.js";
import {
  parseDomainRoutes,
  renderDomainRoutes,
  retargetDomainRoutes,
  routeUpstream,
} from "./domain-routes.js";
import type { RegistryClient } from "./registry-client.js";
import { type WorkerEnvironment, withEnvFile } from "./worker-environment.js";

export type RuntimeManifest = Pick<
  DeliveryManifest,
  "projectId" | "artifactDigest" | "intent" | "limits" | "syntheticDataOnly"
>;

const LABEL = "godseye";
const NON_ROOT_USER = "65532:65532";
const TMPFS_MAX_MIB = 256;
const BYTES_PER_MIB = 1024 * 1024;
const NANO_CPUS_PER_MILLICORE = 1_000_000;
const Inspect = z.array(
  z.object({
    Config: z.object({
      Labels: z.record(z.string(), z.string()).nullable(),
      User: z.string(),
      Image: z.string(),
    }),
    State: z.object({ Running: z.boolean() }),
    Mounts: z.array(z.object({ Type: z.string(), Destination: z.string() })),
    HostConfig: z.object({
      Runtime: z.string(),
      ReadonlyRootfs: z.boolean(),
      Privileged: z.boolean(),
      CapDrop: z.array(z.string()).nullable(),
      CapAdd: z.array(z.string()).nullable(),
      SecurityOpt: z.array(z.string()).nullable(),
      NetworkMode: z.string(),
      PidMode: z.string(),
      IpcMode: z.string(),
      Memory: z.number(),
      MemorySwap: z.number(),
      NanoCpus: z.number(),
      PidsLimit: z.number().nullable(),
      Binds: z.array(z.string()).nullable(),
      Devices: z.array(z.unknown()).nullable(),
      PortBindings: z.record(z.string(), z.unknown()).nullable(),
      PublishAllPorts: z.boolean(),
    }),
  }),
);
const NetworkInspect = z.array(
  z.object({ Internal: z.boolean(), Labels: z.record(z.string(), z.string()).nullable() }),
);

export interface DockerRuntimeConfig {
  registry: RegistryClient;
  routes: RouteStore;
  /** Optional store for the per-environment custom-domain file; absent keeps domains unpublishable. */
  domainRoutes?: RouteStore;
  run: CommandRunner;
  /** Name of the Caddy container that terminates TLS; it joins each per-environment network. */
  caddyContainer: string;
  /** App domain, e.g. `godseye.example.com`; hosts are `<environmentId>.<domain>`, one cert each. */
  appDomain: string;
  containerPort?: number;
  healthPath?: string;
  runtime?: string;
  caddyConfigPath?: string;
  previewOnly?: boolean;
}
interface DomainChange {
  before: string | null;
  next: string | null;
}
export const containerName = (scope: DeliveryScope) => `gdy-${scope.runId}`;
export const networkName = (scope: DeliveryScope) => `gdy-env-${scope.environmentId}`;

/**
 * Docker (gVisor/runsc) runtime on the professional VM. All state is derived from Docker labels
 * and the Caddy route file, so every method is idempotent and `inspect` reconciles after a lost
 * acknowledgment without in-memory knowledge. Images are never removed here, which retains
 * previous digests for rollback.
 */
export class DockerRuntime {
  private readonly locks = new Map<string, Promise<unknown>>();
  private routeChanges: Promise<unknown> = Promise.resolve();
  private readonly port: number;
  constructor(private readonly config: DockerRuntimeConfig) {
    this.port = config.containerPort ?? 8080;
  }
  private serialized<T>(environmentId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(environmentId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const pending = next.catch(() => undefined);
    this.locks.set(environmentId, pending);
    void pending.then(() => {
      if (this.locks.get(environmentId) === pending) this.locks.delete(environmentId);
    });
    return next;
  }
  private docker(args: readonly string[]) {
    return this.config.run(["docker", ...args]);
  }
  private async dockerOk(args: readonly string[], what: string) {
    const result = await this.docker(args);
    if (result.code !== 0) throw new Error(`Docker ${what} failed`);
    return result.stdout;
  }
  private host(scope: DeliveryScope) {
    return `${scope.environmentId}.${this.config.appDomain}`;
  }
  private labels(scope: DeliveryScope, digest: string) {
    return {
      [`${LABEL}.managed`]: "true",
      [`${LABEL}.environment`]: scope.environmentId,
      [`${LABEL}.run`]: scope.runId,
      [`${LABEL}.ownership`]: scope.ownership,
      [`${LABEL}.digest`]: digest,
      [`${LABEL}.manifest`]: scope.manifestHash,
    };
  }
  private owned(
    labels: Record<string, string> | null,
    scope: DeliveryScope,
    digest: string | null,
  ) {
    return (
      labels?.[`${LABEL}.managed`] === "true" &&
      labels[`${LABEL}.run`] === scope.runId &&
      labels[`${LABEL}.environment`] === scope.environmentId &&
      labels[`${LABEL}.ownership`] === scope.ownership &&
      labels[`${LABEL}.manifest`] === scope.manifestHash &&
      (digest === null || labels[`${LABEL}.digest`] === digest)
    );
  }
  private async container(name: string) {
    const result = await this.docker(["inspect", "--type", "container", name]);
    if (result.code !== 0) {
      if (/no such (container|object)/i.test(result.stderr)) return null;
      throw new Error("Docker container inspection failed");
    }
    return Inspect.parse(JSON.parse(result.stdout))[0] ?? null;
  }
  private async network(name: string) {
    const found = await this.docker(["network", "inspect", name]);
    if (found.code !== 0) {
      if (/no such network|network .+ not found/i.test(found.stderr)) return null;
      throw new Error("Docker environment network inspection failed");
    }
    const [network] = NetworkInspect.parse(JSON.parse(found.stdout));
    if (!network) throw new Error("Docker environment network inspection is empty");
    return network;
  }
  private async ensureNetwork(scope: DeliveryScope) {
    const name = networkName(scope);
    const network = await this.network(name);
    if (network) {
      if (
        !network?.Internal ||
        network.Labels?.[`${LABEL}.environment`] !== scope.environmentId ||
        network.Labels[`${LABEL}.ownership`] === undefined ||
        (this.config.previewOnly && network.Labels[`${LABEL}.ownership`] !== scope.ownership)
      )
        throw new Error("Environment network is foreign or not internal");
      return;
    }
    await this.dockerOk(
      [
        "network",
        "create",
        "--driver",
        "bridge",
        "--internal",
        "--label",
        `${LABEL}.environment=${scope.environmentId}`,
        "--label",
        `${LABEL}.ownership=${scope.ownership}`,
        name,
      ],
      "network create",
    );
  }
  private async connectCaddy(scope: DeliveryScope) {
    const result = await this.docker([
      "network",
      "connect",
      networkName(scope),
      this.config.caddyContainer,
    ]);
    if (result.code !== 0 && !/already exists|already connected/i.test(result.stderr))
      throw new Error("Docker network connect failed");
  }
  private createArguments(
    scope: DeliveryScope,
    manifest: RuntimeManifest,
    reference: string,
    envFile: string | null,
  ) {
    const { limits } = manifest;
    const tmpfs = Math.min(limits.storageGiB * 1024, TMPFS_MAX_MIB);
    const labels = Object.entries(this.labels(scope, manifest.artifactDigest ?? "")).flatMap(
      ([key, value]) => ["--label", `${key}=${value}`],
    );
    return [
      "create",
      "--name",
      containerName(scope),
      `--runtime=${this.config.runtime ?? "runsc"}`,
      "--network",
      networkName(scope),
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--user",
      NON_ROOT_USER,
      "--pids-limit",
      String(limits.pids),
      "--memory",
      `${limits.memoryMiB}m`,
      "--memory-swap",
      `${limits.memoryMiB}m`,
      "--cpus",
      (limits.cpuMilliCores / 1000).toFixed(3),
      "--tmpfs",
      `/tmp:rw,noexec,nosuid,nodev,size=${tmpfs}m`,
      "--restart",
      "no",
      "--log-driver",
      "local",
      "--log-opt",
      "max-size=10m",
      "--log-opt",
      "max-file=2",
      "--env",
      `PORT=${this.port}`,
      ...(envFile ? ["--env-file", envFile] : []),
      ...labels,
      reference,
    ];
  }
  async stage(
    scope: DeliveryScope,
    manifest: RuntimeManifest,
    artifact: Pick<DeliveryArtifactView, "digest">,
    env?: WorkerEnvironment,
  ) {
    return this.serialized(scope.environmentId, async () => {
      await this.ensureNetwork(scope);
      const reference = this.config.registry.reference(imageName(manifest), artifact.digest);
      if ((await this.docker(["image", "inspect", reference])).code !== 0)
        await this.dockerOk(["pull", reference], "pull");
      const existing = await this.container(containerName(scope));
      if (existing) {
        if (!this.owned(existing.Config.Labels, scope, artifact.digest))
          throw new Error("Refusing to adopt a foreign container");
        if (!this.hardened(existing, scope, manifest))
          throw new Error("Existing delivery runtime differs from the admitted policy");
      } else {
        if (this.config.previewOnly && (await this.previewContainers(scope)).length >= 2)
          throw new Error("Preview already has two retained runtime containers");
        // Values travel in a short-lived 0600 file, never on the docker command line.
        await withEnvFile(env, (file) =>
          this.dockerOk(this.createArguments(scope, manifest, reference, file), "create"),
        );
        const created = await this.container(containerName(scope));
        if (
          !created ||
          !this.owned(created.Config.Labels, scope, artifact.digest) ||
          !this.hardened(created, scope, manifest)
        )
          throw new Error("Created delivery runtime differs from the admitted policy");
      }
      if (!existing?.State.Running) await this.dockerOk(["start", containerName(scope)], "start");
      await this.connectCaddy(scope);
    });
  }
  /** Full policy check on what the Engine reports, never on the arguments this code sent. */
  private hardened(
    found: z.infer<typeof Inspect>[number],
    scope: DeliveryScope,
    manifest: RuntimeManifest,
  ) {
    const host = found.HostConfig;
    const capDrop = host.CapDrop ?? [];
    const { artifactDigest, limits } = manifest;
    return (
      artifactDigest !== null &&
      found.Config.Image === this.config.registry.reference(imageName(manifest), artifactDigest) &&
      host.Runtime === (this.config.runtime ?? "runsc") &&
      host.ReadonlyRootfs &&
      !host.Privileged &&
      capDrop.length === 1 &&
      capDrop[0] === "ALL" &&
      (host.CapAdd ?? []).length === 0 &&
      (host.SecurityOpt ?? []).some(
        (option) => option === "no-new-privileges" || option === "no-new-privileges:true",
      ) &&
      found.Config.User === NON_ROOT_USER &&
      host.NetworkMode === networkName(scope) &&
      host.PidMode === "" &&
      host.IpcMode !== "host" &&
      !host.IpcMode.startsWith("container:") &&
      host.Memory === limits.memoryMiB * BYTES_PER_MIB &&
      host.MemorySwap === host.Memory &&
      host.NanoCpus === limits.cpuMilliCores * NANO_CPUS_PER_MILLICORE &&
      host.PidsLimit === limits.pids &&
      found.Mounts.every((mount) => mount.Type === "tmpfs" && mount.Destination === "/tmp") &&
      (host.Binds ?? []).length === 0 &&
      (host.Devices ?? []).length === 0 &&
      Object.keys(host.PortBindings ?? {}).length === 0 &&
      !host.PublishAllPorts
    );
  }
  private async healthy(scope: DeliveryScope) {
    const probe = await this.config.run([
      "docker",
      "exec",
      this.config.caddyContainer,
      "wget",
      "-q",
      "-T",
      "3",
      "-O",
      "/dev/null",
      `http://${containerName(scope)}:${this.port}${this.config.healthPath ?? "/"}`,
    ]);
    return probe.code === 0;
  }
  async inspect(scope: DeliveryScope, manifest: RuntimeManifest): Promise<DeploymentInspection> {
    if (manifest.intent === "cleanup") return this.inspectCleanup(scope, manifest);
    const found = await this.container(containerName(scope));
    const owned = found !== null && this.owned(found.Config.Labels, scope, manifest.artifactDigest);
    if (found && !owned) throw new Error("Container name is held by a foreign resource");
    const route = await this.config.routes.read(scope.environmentId);
    const active = Boolean(
      owned &&
        found.State.Running &&
        manifest.artifactDigest &&
        route === this.platformRoute(scope, manifest.artifactDigest) &&
        (await this.routeIsLoaded(scope)),
    );
    const privateRuntime = !owned || this.hardened(found, scope, manifest);
    const ready = Boolean(
      owned && privateRuntime && found.State.Running && (await this.healthy(scope)),
    );
    return {
      scope: structuredClone(scope),
      digest: manifest.artifactDigest,
      present: owned,
      ready,
      active,
      privateRuntime,
      syntheticDataOnly: manifest.syntheticDataOnly,
      ...(active ? { url: `https://${this.host(scope)}` } : {}),
      evidence: owned ? "docker-runsc-label-inspection" : "docker-owned-absence",
    };
  }
  private async routeIsLoaded(scope: DeliveryScope) {
    const upstreams = await caddyUpstreams(
      this.config.run,
      this.config.caddyContainer,
      this.host(scope),
    );
    return upstreams.size === 1 && upstreams.has(`${containerName(scope)}:${this.port}`);
  }
  private platformRoute(scope: DeliveryScope, digest: string) {
    return renderRoute({
      environmentId: scope.environmentId,
      host: this.host(scope),
      upstream: `${containerName(scope)}:${this.port}`,
      owner: { runId: scope.runId, ownership: scope.ownership, digest },
    });
  }
  async promote(scope: DeliveryScope, manifest: RuntimeManifest, previous: DeliveryScope | null) {
    return this.serialized(scope.environmentId, async () => {
      const current = await this.inspect(scope, manifest);
      if (!current.ready || !current.privateRuntime || !manifest.artifactDigest)
        throw new Error("Target runtime is not ready for traffic selection");
      const before = await this.config.routes.read(scope.environmentId);
      const holder = parseRoute(before);
      if (before !== null && !holder) throw new Error("Route file is not platform-owned");
      const next = this.platformRoute(scope, manifest.artifactDigest);
      if (
        holder &&
        before !== next &&
        (holder.runId !== previous?.runId || holder.ownership !== previous.ownership)
      )
        throw new Error("The current route belongs to a different deployment");
      // Custom-domain blocks of the environment follow the same upstream in the same reload.
      const domain = await this.domainChange(scope.environmentId, (content) =>
        retargetDomainRoutes(content, `${containerName(scope)}:${this.port}`),
      );
      await this.swap(scope.environmentId, before, next, domain);
      if (!(await this.routeIsLoaded(scope)))
        throw new Error("Caddy has not loaded the selected delivery route");
      if (previous && previous.runId !== scope.runId) await this.retire(previous);
    });
  }
  private async domainChange(
    environmentId: string,
    transform: (before: string) => string,
  ): Promise<DomainChange | undefined> {
    const store = this.config.domainRoutes;
    if (!store) return undefined;
    const before = await store.read(environmentId);
    if (before === null) return undefined;
    if (parseDomainRoutes(before)?.environmentId !== environmentId)
      throw new Error("Domain route file is not platform-owned by this environment");
    return { before, next: transform(before) };
  }
  /**
   * Replaces the complete custom-domain set of an environment (an empty set removes the file). The
   * blocks proxy to the environment's current route upstream, or answer 503 while it has none.
   */
  async publishDomains(environmentId: string, hostnames: readonly string[]) {
    const store = this.config.domainRoutes;
    if (!store) throw new Error("Custom domain routes are not configured");
    return this.serialized(environmentId, async () => {
      const before = await store.read(environmentId);
      if (before !== null && parseDomainRoutes(before)?.environmentId !== environmentId)
        throw new Error("Domain route file is not platform-owned");
      const upstream = routeUpstream(await this.config.routes.read(environmentId));
      const next = hostnames.length
        ? renderDomainRoutes({ environmentId, upstream, hostnames: [...hostnames] })
        : null;
      if (next === before) return;
      await this.swap(environmentId, undefined, undefined, { before, next });
    });
  }
  private reloadCommands() {
    const config = this.config.caddyConfigPath ?? "/etc/caddy/Caddyfile";
    const base = ["docker", "exec", this.config.caddyContainer, "caddy"];
    return {
      validate: [...base, "validate", "--config", config],
      reload: [...base, "reload", "--config", config],
    };
  }
  /** Replace or remove the route; on any failure restore the previous bytes and reload them. */
  private swap(
    environmentId: string,
    before: string | null | undefined,
    next: string | null | undefined,
    domain?: DomainChange,
  ) {
    const pending = this.routeChanges.then(() =>
      this.applyRoutes(environmentId, before, next, domain),
    );
    this.routeChanges = pending.catch(() => undefined);
    return pending;
  }
  private async applyRoutes(
    environmentId: string,
    before: string | null | undefined,
    next: string | null | undefined,
    domain?: DomainChange,
  ) {
    const put = async (store: RouteStore, content: string | null) => {
      if (content === null) await store.remove(environmentId);
      else await store.write(environmentId, content);
    };
    const domains = this.config.domainRoutes;
    try {
      if (next !== undefined) await put(this.config.routes, next);
      if (domain && domains) await put(domains, domain.next);
      await reloadCaddy(this.config.run, this.reloadCommands());
    } catch (error) {
      if (before !== undefined) await put(this.config.routes, before);
      if (domain && domains) await put(domains, domain.before);
      await reloadCaddy(this.config.run, this.reloadCommands()).catch(() => undefined);
      throw error;
    }
  }
  private async retire(previous: DeliveryScope) {
    const found = await this.container(containerName(previous));
    if (!found || !this.owned(found.Config.Labels, previous, null)) return;
    await this.dockerOk(["rm", "--force", containerName(previous)], "remove previous");
  }
  private async previewContainers(scope: DeliveryScope) {
    const listing = await this.dockerOk(
      [
        "ps",
        "--all",
        "--quiet",
        "--no-trunc",
        "--filter",
        `label=${LABEL}.managed=true`,
        "--filter",
        `label=${LABEL}.environment=${scope.environmentId}`,
        "--filter",
        `label=${LABEL}.ownership=${scope.ownership}`,
      ],
      "list",
    );
    return listing.split(/\s+/).filter(Boolean);
  }
  private async previewNetwork(scope: DeliveryScope) {
    const network = await this.network(networkName(scope));
    if (
      network &&
      (!network.Internal ||
        network.Labels?.[`${LABEL}.environment`] !== scope.environmentId ||
        network.Labels[`${LABEL}.ownership`] !== scope.ownership)
    )
      throw new Error("Preview network is foreign or not internal");
    return network;
  }
  private async previewRoute(scope: DeliveryScope) {
    const content = await this.config.routes.read(scope.environmentId);
    if (content !== null && parseRoute(content)?.ownership !== scope.ownership)
      throw new Error("Preview route is foreign");
    return content;
  }
  private async inspectCleanup(
    scope: DeliveryScope,
    manifest: RuntimeManifest,
  ): Promise<DeploymentInspection> {
    const [containers, network, route] = await Promise.all([
      this.previewContainers(scope),
      this.previewNetwork(scope),
      this.previewRoute(scope),
    ]);
    const domain = await this.domainChange(scope.environmentId, (content) =>
      retargetDomainRoutes(content, null),
    );
    const present = Boolean(
      containers.length || network || route || (domain && domain.before !== domain.next),
    );
    const routePresent =
      present ||
      (await caddyUpstreams(this.config.run, this.config.caddyContainer, this.host(scope))).size >
        0;
    return {
      scope: structuredClone(scope),
      digest: manifest.artifactDigest,
      present: routePresent,
      ready: false,
      active: false,
      privateRuntime: true,
      syntheticDataOnly: manifest.syntheticDataOnly,
      evidence: routePresent
        ? "docker-preview-resources-present"
        : "docker-preview-resources-absent",
    };
  }
  async cleanup(scope: DeliveryScope) {
    return this.serialized(scope.environmentId, async () => {
      const network = await this.previewNetwork(scope);
      const before = await this.previewRoute(scope);
      // Also withdraw a custom route if the platform route disappeared during an earlier cleanup.
      const domain = await this.domainChange(scope.environmentId, (content) =>
        retargetDomainRoutes(content, null),
      );
      if (
        before !== null ||
        (domain && domain.before !== domain.next) ||
        (await caddyUpstreams(this.config.run, this.config.caddyContainer, this.host(scope))).size >
          0
      )
        await this.swap(scope.environmentId, before, null, domain);
      for (const id of await this.previewContainers(scope))
        await this.dockerOk(["rm", "--force", id], "remove");
      if (!network) return;
      const name = networkName(scope);
      // Removing the network supplies the positive absence check if Caddy was already disconnected.
      await this.docker(["network", "disconnect", "--force", name, this.config.caddyContainer]);
      await this.dockerOk(["network", "rm", name], "remove preview network");
    });
  }
}
