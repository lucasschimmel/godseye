import { readFile, statfs } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import {
  InfrastructureCapacity,
  InfrastructureObservation,
  type InfrastructureProviderBinding,
} from "@godseye/contracts";
import { z } from "zod";
import { fingerprint } from "../../../packages/core/src/journal.js";
import { type DockerCellStorage, hostCommand } from "./docker-cell-storage.js";
import { readPrivateJson } from "./private-json.js";

const Attestation = z
  .object({
    bootId: z.uuid(),
    dockerGeneration: z.string().regex(/^[1-9][0-9]*$/),
    checkedAt: z.iso.datetime(),
    hostCapacity: InfrastructureCapacity,
  })
  .strict();
const Limits = z.object({
  CgroupVersion: z.literal("2"),
  MemoryLimit: z.literal(true),
  SwapLimit: z.literal(true),
  CpuCfsQuota: z.literal(true),
  PidsLimit: z.literal(true),
  ServerVersion: z.string().min(1),
  SecurityOptions: z.array(z.string()),
  Runtimes: z.object({
    runsc: z.object({
      path: z.literal("/usr/bin/runsc"),
      runtimeArgs: z.tuple([z.literal("--platform=systrap")]),
    }),
  }),
});
const ATTESTATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const OBSERVATION_TTL_MS = 4 * 60 * 1000;

export async function probeDockerCellHost(
  host: {
    binding: z.infer<typeof InfrastructureProviderBinding>;
    quotaMount: string;
    stateDirectory: string;
  },
  storage: DockerCellStorage,
) {
  const now = Date.now();
  const receipt = Attestation.parse(
    readPrivateJson(join(host.stateDirectory, "qualification.json")),
  );
  const [bootId, generation, info, filesystem, pidMax] = await Promise.all([
    readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    hostCommand("/usr/bin/systemctl", [
      "show",
      "--value",
      "-p",
      "ActiveEnterTimestampMonotonic",
      "docker.service",
    ]),
    hostCommand("/usr/bin/docker", ["info", "--format", "{{json .}}"]),
    statfs(host.quotaMount, { bigint: true }),
    readFile("/proc/sys/kernel/pid_max", "utf8"),
    storage.checkMount(),
  ]);
  const effective = Limits.parse(JSON.parse(info));
  const age = now - Date.parse(receipt.checkedAt);
  if (
    age < 0 ||
    age >= ATTESTATION_MAX_AGE_MS ||
    receipt.bootId !== bootId.trim() ||
    receipt.dockerGeneration !== generation ||
    !effective.Runtimes.runsc ||
    !effective.SecurityOptions.includes("name=seccomp,profile=builtin")
  )
    throw new Error("Docker cell host qualification needs a current isolation receipt");
  const expiresAt = new Date(
    Math.min(now + OBSERVATION_TTL_MS, Date.parse(receipt.checkedAt) + ATTESTATION_MAX_AGE_MS),
  ).toISOString();
  const observation = InfrastructureObservation.parse({
    source: "docker-cell-helper",
    version: host.binding.version,
    target: "professional-vm",
    providerBinding: host.binding,
    observedAt: new Date(now).toISOString(),
    expiresAt,
    capacity: {
      cpuMilliCores: availableParallelism() * 1000,
      memoryMiB: Math.floor(totalmem() / 1_048_576),
      storageGiB: Number((filesystem.bavail * filesystem.bsize) / 1_073_741_824n),
      pids: Number(pidMax.trim()),
    },
    hostCapacity: receipt.hostCapacity,
    filesystem: null,
    platform: `Docker ${effective.ServerVersion} and qualified runsc`,
    qualification: {
      runtime: true,
      systrap: true,
      limits: true,
      persistentQuota: true,
      firewallIpv4: true,
      firewallIpv6: true,
      artifactVerification: true,
    },
    reasons: [],
  });
  return {
    observation,
    evidence: `host:${fingerprint(receipt)}`,
    defaultSeccompDigest: `sha256:${fingerprint({ engine: effective.ServerVersion, options: effective.SecurityOptions })}`,
  };
}
