import { ApplicationWorkload, CompiledApplicationManifest } from "@godseye/contracts";
import { z } from "zod";

const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const ObjectName = z.string().regex(/^gse-[a-f0-9-]{36}-(app|net|data)$/);
const Scope = z
  .object({
    allocationId: z.uuid(),
    projectId: z.uuid(),
    environmentId: z.uuid(),
    manifestHash: Hash,
    ownership: Hash,
    epoch: z.number().int().nonnegative(),
  })
  .strict();

export const DockerCellCreateRequest = z
  .object({
    operation: z.literal("network.create"),
    scope: Scope,
    manifest: CompiledApplicationManifest,
  })
  .strict();

export const DockerHelperRequest = z.discriminatedUnion("operation", [
  z
    .object({ operation: z.literal("image.inspect"), image: ApplicationWorkload.shape.image })
    .strict(),
  DockerCellCreateRequest,
  z
    .object({
      operation: z.literal("quota.allocate"),
      scope: Scope,
      quotaGiB: ApplicationWorkload.shape.dataGiB,
    })
    .strict(),
  z.object({ operation: z.literal("quota.inspect"), allocationId: z.uuid() }).strict(),
  z.object({ operation: z.literal("network.prove"), id: Hash }).strict(),
  z.object({ operation: z.literal("host.probe") }).strict(),
  z.object({ operation: z.literal("allocation.release"), scope: Scope }).strict(),
  z
    .object({
      operation: z.literal("sandbox.create"),
      scope: Scope,
      manifest: CompiledApplicationManifest,
      networkId: Hash,
      volume: ObjectName,
    })
    .strict(),
  z
    .object({
      operation: z.enum(["network.inspect", "sandbox.inspect", "sandbox.start", "sandbox.stop"]),
      id: Hash,
    })
    .strict(),
  z.object({ operation: z.enum(["network.find", "sandbox.find"]), name: ObjectName }).strict(),
]);
export type DockerHelperRequestInput = z.infer<typeof DockerHelperRequest>;

export const DOCKER_HELPER_REQUEST_BYTES = 32 * 1024;
