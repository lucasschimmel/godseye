import { describe, expect, it } from "vitest";
import { DockerCellHelper } from "../apps/control-api/src/docker-cell-helper.js";
import { DockerTransportFixture, dockerEvidenceFixture } from "./infra-docker-helpers.js";

function fixture() {
  const evidence = dockerEvidenceFixture();
  const transport = new DockerTransportFixture(evidence);
  const proof = async () => {
    throw new Error("Unexpected qualification or storage call");
  };
  const helper = new DockerCellHelper(
    {
      binding: {
        providerId: "docker.local",
        targetId: evidence.target.targetId,
        version: evidence.target.version,
        policyVersion: evidence.manifest.policyVersion,
      },
      stateDirectory: "/unconfigured/docker-cells",
      quotaMount: "/unconfigured/pg",
      maxCellDataGiB: 4,
      ipv4Pool: "10.40.0.0/16",
      ipv6Pool: "fd40:1234:5678::/48",
      allowedImages: [evidence.manifest.image],
    },
    transport,
    { inspect: proof, allocate: proof, assertEmpty: proof, releaseEmpty: proof },
    proof,
  );
  return { helper, transport, evidence };
}

describe("restricted Docker cell helper commands", () => {
  it("refuses daemon-level commands and extra Engine options before touching Docker", async () => {
    const { helper, transport, evidence } = fixture();

    await expect(
      helper.execute({ operation: "containers.exec", id: evidence.sandboxId }),
    ).rejects.toThrow();
    await expect(
      helper.execute({
        operation: "network.create",
        scope: evidence.scope,
        manifest: evidence.manifest,
        HostConfig: { Privileged: true },
      }),
    ).rejects.toThrow();

    expect(transport.mutations).toEqual([]);
  });

  it("recompiles the manifest and refuses a foreign allocation hash before Docker", async () => {
    const { helper, transport, evidence } = fixture();
    const scope = { ...evidence.scope, manifestHash: "f".repeat(64) };

    await expect(
      helper.execute({
        operation: "network.create",
        scope,
        manifest: evidence.manifest,
      }),
    ).rejects.toThrow("policy refused");

    expect(transport.mutations).toEqual([]);
  });
});
