import { request } from "node:http";
import type { DeliveryArtifactView } from "@godseye/contracts";
import { DeliveryLimits } from "@godseye/contracts";
import type { DeliveryScope, DeploymentInspection } from "@godseye/core";
import { fingerprint } from "@godseye/core";
import { z } from "zod";
import {
  DeliveryScopeEvidence,
  DeploymentObservation,
} from "../../../../packages/core/src/delivery-evidence.js";
import type { DockerRuntime, RuntimeManifest } from "./docker-runtime.js";
import { WorkerEnvironment } from "./worker-environment.js";

export const PREVIEW_REQUEST_BYTES = 8192;
const TIMEOUT_MS = 300_000;
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const manifestSchema = z
  .object({
    projectId: z.string().uuid(),
    artifactDigest: digest.nullable(),
    intent: z.enum(["release", "rollback", "cleanup"]),
    limits: DeliveryLimits,
    syntheticDataOnly: z.literal(true),
  })
  .strict();
const scope = DeliveryScopeEvidence;
const fields = { scope, manifest: manifestSchema };
const requestSchema = z.discriminatedUnion("operation", [
  z
    .object({ ...fields, operation: z.literal("stage"), env: WorkerEnvironment.optional() })
    .strict(),
  z.object({ ...fields, operation: z.literal("inspect") }).strict(),
  z.object({ ...fields, operation: z.literal("promote"), previous: scope.nullable() }).strict(),
  z.object({ ...fields, operation: z.literal("cleanup") }).strict(),
]);
const enrollmentSchema = z
  .object({
    projectId: z.string().uuid(),
    environmentId: z.string().uuid(),
    policyId: z.string().uuid(),
    expiresAt: z.string().datetime(),
    limits: DeliveryLimits,
  })
  .strict();

export const PreviewEnrollments = z
  .array(enrollmentSchema)
  .max(8)
  .superRefine((rows, context) => {
    if (new Set(rows.map((row) => row.environmentId)).size !== rows.length)
      context.addIssue({
        code: "custom",
        message: "Preview enrollments must use distinct environments",
      });
  });
type Enrollment = z.infer<typeof enrollmentSchema>;
type PreviewRequest = z.infer<typeof requestSchema>;
type Operations = Pick<DockerRuntime, "stage" | "inspect" | "promote" | "cleanup">;

export class PreviewRequestRefused extends Error {}

function authorize(input: PreviewRequest, enrollment: Enrollment | undefined, now: number) {
  const { scope, manifest } = input;
  if (
    !enrollment ||
    manifest.projectId !== scope.projectId ||
    enrollment.projectId !== scope.projectId
  )
    throw new PreviewRequestRefused("Preview environment is not enrolled");
  const { projectId, environmentId, policyId } = enrollment;
  if (scope.ownership !== fingerprint({ projectId, environmentId, policyId }))
    throw new PreviewRequestRefused("Preview ownership differs from enrollment");
  if (
    input.operation === "promote" &&
    input.previous &&
    (input.previous.projectId !== projectId ||
      input.previous.environmentId !== environmentId ||
      input.previous.ownership !== scope.ownership)
  )
    throw new PreviewRequestRefused("Previous runtime is outside this preview");
  if (
    input.operation === "stage" &&
    input.env &&
    ((input.env.GODSEYE_PROJECT_ID ?? projectId) !== projectId ||
      (input.env.GODSEYE_ENVIRONMENT_ID ?? environmentId) !== environmentId)
  )
    throw new PreviewRequestRefused("Worker environment is outside this preview");
  if (input.operation === "cleanup" && manifest.intent !== "cleanup")
    throw new PreviewRequestRefused("Preview cleanup requires cleanup intent");
  if (input.operation !== "stage" && input.operation !== "promote") return;
  if (
    manifest.intent === "cleanup" ||
    !manifest.artifactDigest ||
    Date.parse(enrollment.expiresAt) <= now
  )
    throw new PreviewRequestRefused("Preview mutation is unavailable");
  for (const field of ["cpuMilliCores", "memoryMiB", "storageGiB", "pids"] as const)
    if (manifest.limits[field] > enrollment.limits[field])
      throw new PreviewRequestRefused("Preview exceeds its enrolled resource limits");
}

/** Privileged entry point accepts operation-specific data, never command vectors or filesystem paths. */
export function previewRequestHandler(
  runtime: Operations,
  approved: readonly Enrollment[],
  now = Date.now,
) {
  const enrollments = new Map(approved.map((item) => [item.environmentId, item]));
  return async (raw: unknown) => {
    const input = requestSchema.safeParse(raw);
    if (!input.success) throw new PreviewRequestRefused("Invalid preview operation");
    const { scope, manifest } = input.data;
    authorize(input.data, enrollments.get(scope.environmentId), now());
    switch (input.data.operation) {
      case "stage":
        await runtime.stage(
          scope,
          manifest,
          { digest: digest.parse(manifest.artifactDigest) },
          input.data.env,
        );
        return null;
      case "inspect":
        return runtime.inspect(scope, manifest);
      case "promote":
        await runtime.promote(scope, manifest, input.data.previous);
        return null;
      case "cleanup":
        await runtime.cleanup(scope);
        return null;
    }
  };
}

/** Unprivileged client strips metadata not needed at the privileged boundary. */
export class SocketPreviewRuntime {
  constructor(private readonly socketPath: string) {}

  private send(
    operation: PreviewRequest["operation"],
    scope: DeliveryScope,
    manifest: RuntimeManifest,
    extra: { previous?: DeliveryScope | null; env?: WorkerEnvironment } = {},
  ) {
    const { projectId, artifactDigest, intent, limits, syntheticDataOnly } = manifest;
    const body = JSON.stringify({
      operation,
      scope,
      manifest: { projectId, artifactDigest, intent, limits, syntheticDataOnly },
      ...extra,
    });
    return new Promise<unknown>((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: this.socketPath,
          method: "POST",
          path: "/preview",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (response) => {
          if (response.statusCode !== 200) {
            response.resume();
            reject(new Error("Delivery helper refused or could not complete the request"));
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > PREVIEW_REQUEST_BYTES)
              response.destroy(new Error("Delivery helper response is too large"));
            else chunks.push(chunk);
          });
          response.on("error", reject);
          response.on("end", () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              reject(new Error("Delivery helper sent an invalid response"));
            }
          });
        },
      );
      outgoing.on("error", reject);
      outgoing.setTimeout(TIMEOUT_MS, () =>
        outgoing.destroy(new Error("Delivery helper timed out")),
      );
      outgoing.end(body);
    });
  }
  async stage(
    scope: DeliveryScope,
    manifest: RuntimeManifest,
    artifact: Pick<DeliveryArtifactView, "digest">,
    env?: WorkerEnvironment,
  ) {
    if (artifact.digest !== manifest.artifactDigest)
      throw new Error("Delivery artifact digest differs");
    await this.send("stage", scope, manifest, env ? { env } : {});
  }
  async inspect(scope: DeliveryScope, manifest: RuntimeManifest): Promise<DeploymentInspection> {
    return DeploymentObservation.parse(await this.send("inspect", scope, manifest));
  }
  async promote(scope: DeliveryScope, manifest: RuntimeManifest, previous: DeliveryScope | null) {
    await this.send("promote", scope, manifest, { previous });
  }
  async cleanup(scope: DeliveryScope, manifest: RuntimeManifest) {
    await this.send("cleanup", scope, manifest);
  }
}
