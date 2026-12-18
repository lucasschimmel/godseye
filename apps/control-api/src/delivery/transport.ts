import type { DeliveryArtifactView } from "@godseye/contracts";
import type { DeliveryManifest, DeliveryScope, ManagedDeliveryTransport } from "@godseye/core";
import type { JenkinsBuildBackend } from "./build-backend.js";
import type { DockerRuntime } from "./docker-runtime.js";
import type { WorkerEnvironmentSource } from "./worker-environment.js";

/** Jenkins builds, Docker/runsc runs; Caddy swaps traffic. Wrapped by ManagedDeliveryProvider. */
export class DockerJenkinsTransport implements ManagedDeliveryTransport {
  constructor(
    private readonly builds: JenkinsBuildBackend,
    private readonly runtime: Pick<DockerRuntime, "stage" | "inspect" | "promote"> & {
      cleanup(scope: DeliveryScope, manifest: DeliveryManifest): Promise<void>;
    },
    /** Application job worker environment (ADR-032); absent keeps containers without it. */
    private readonly workerEnvironment?: WorkerEnvironmentSource,
  ) {}
  build(scope: DeliveryScope, manifest: DeliveryManifest, guard: () => Promise<void>) {
    return this.builds.build(scope, manifest, guard);
  }
  inspectBuild(scope: DeliveryScope, manifest: DeliveryManifest) {
    return this.builds.inspectBuild(scope, manifest);
  }
  async stage(
    scope: DeliveryScope,
    manifest: DeliveryManifest,
    artifact: DeliveryArtifactView,
    guard: () => Promise<void>,
  ) {
    await guard();
    await this.runtime.stage(scope, manifest, artifact, this.workerEnvironment?.(scope));
  }
  readiness(scope: DeliveryScope, manifest: DeliveryManifest) {
    return this.runtime.inspect(scope, manifest);
  }
  async promote(
    scope: DeliveryScope,
    manifest: DeliveryManifest,
    previous: DeliveryScope | null,
    guard: () => Promise<void>,
  ) {
    await guard();
    await this.runtime.promote(scope, manifest, previous);
  }
  inspect(scope: DeliveryScope, manifest: DeliveryManifest) {
    return this.runtime.inspect(scope, manifest);
  }
  async cleanup(scope: DeliveryScope, manifest: DeliveryManifest, guard: () => Promise<void>) {
    await guard();
    await this.runtime.cleanup(scope, manifest);
  }
}
