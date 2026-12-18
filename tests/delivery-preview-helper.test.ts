import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { fingerprint } from "@godseye/core";
import { describe, expect, it, vi } from "vitest";
import {
  PreviewEnrollments,
  previewRequestHandler,
} from "../apps/control-api/src/delivery/preview-runtime-helper.js";
import { verifyDeliveryReceipt } from "../apps/control-api/src/delivery/qualification-receipt.js";
import { deliveryLabManifest } from "./delivery-lab-manifest.js";

function setup() {
  const { scope, manifest } = deliveryLabManifest();
  const { projectId, environmentId, policyId, limits } = manifest;
  const expiresAt = new Date("2026-11-22T16:00:00.000Z");
  const approved = PreviewEnrollments.parse([
    { projectId, environmentId, policyId, limits, expiresAt: expiresAt.toISOString() },
  ]);
  const runtime = { stage: vi.fn(), promote: vi.fn(), inspect: vi.fn(), cleanup: vi.fn() };
  const previewScope = { ...scope, ownership: fingerprint({ projectId, environmentId, policyId }) };
  const previewManifest = {
    projectId,
    limits,
    intent: "release",
    syntheticDataOnly: true,
    artifactDigest: `sha256:${"a".repeat(64)}`,
  };
  return { runtime, approved, expiresAt, scope: previewScope, manifest: previewManifest };
}

describe("privileged preview operation boundary", () => {
  it("refuses every environment when the operator has enrolled none", async () => {
    const { runtime, scope, manifest } = setup();
    await expect(
      previewRequestHandler(runtime, [])({ operation: "inspect", scope, manifest }),
    ).rejects.toThrow("not enrolled");
  });
  it("passes only the enrolled scope and verified-format digest to stage", async () => {
    const { runtime, approved, expiresAt, scope, manifest } = setup();
    const dispatch = previewRequestHandler(runtime, approved, () => expiresAt.getTime() - 1);
    await dispatch({ operation: "stage", scope, manifest });
    expect(runtime.stage).toHaveBeenCalledExactlyOnceWith(
      scope,
      manifest,
      { digest: manifest.artifactDigest },
      undefined,
    );
  });

  it("rejects a caller-supplied Docker command", async () => {
    const { runtime, approved, scope, manifest } = setup();
    const dispatch = previewRequestHandler(runtime, approved);
    await expect(
      dispatch({ operation: "stage", scope, manifest, args: ["version"] }),
    ).rejects.toThrow("Invalid preview operation");
    expect(runtime.stage).not.toHaveBeenCalled();
  });

  it("rejects a prior runtime from a different enrolled scope", async () => {
    const { runtime, approved, scope, manifest } = setup();
    const dispatch = previewRequestHandler(runtime, approved);
    await expect(
      dispatch({
        operation: "promote",
        scope,
        manifest,
        previous: { ...scope, environmentId: randomUUID() },
      }),
    ).rejects.toThrow("outside this preview");
    expect(runtime.promote).not.toHaveBeenCalled();
  });

  it("rejects a stage that exceeds the enrolled memory ceiling", async () => {
    const { runtime, approved, expiresAt, scope, manifest } = setup();
    const dispatch = previewRequestHandler(runtime, approved, () => expiresAt.getTime() - 1);
    await expect(
      dispatch({
        operation: "stage",
        scope,
        manifest: {
          ...manifest,
          limits: { ...manifest.limits, memoryMiB: manifest.limits.memoryMiB + 1 },
        },
      }),
    ).rejects.toThrow("resource limits");
    expect(runtime.stage).not.toHaveBeenCalled();
  });

  it("fences stage at expiry while allowing protective cleanup of the same scope", async () => {
    const { runtime, approved, expiresAt, scope, manifest } = setup();
    const dispatch = previewRequestHandler(runtime, approved, () => expiresAt.getTime());
    await expect(dispatch({ operation: "stage", scope, manifest })).rejects.toThrow("unavailable");
    await dispatch({
      operation: "cleanup",
      scope,
      manifest: { ...manifest, intent: "cleanup", artifactDigest: null },
    });
    expect(runtime.cleanup).toHaveBeenCalledExactlyOnceWith(scope);
    expect(runtime.stage).not.toHaveBeenCalled();
  });
});

it("accepts a signed qualification receipt and rejects an altered target", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const proof = {
    providerId: "fixture",
    targetId: randomUUID(),
    version: "1",
    generation: 1,
    isolatedBuild: true,
    scopedCheckout: true,
    immutableArtifacts: true,
    trustedChecks: true,
    privateRuntime: true,
    hardQuotas: true,
    firewallIpv4: true,
    firewallIpv6: true,
    evidence: "test-only",
    observedAt: "2026-11-22T16:00:00Z",
    expiresAt: "2026-11-22T16:01:00Z",
  };
  const bytes = Buffer.from(JSON.stringify(proof));
  const signature = sign(null, bytes, privateKey).toString("base64url");
  expect(
    verifyDeliveryReceipt({ payload: bytes.toString("base64url"), signature }, publicKey),
  ).toEqual(proof);
  const altered = Buffer.from(JSON.stringify({ ...proof, targetId: randomUUID() }));
  expect(
    verifyDeliveryReceipt({ payload: altered.toString("base64url"), signature }, publicKey),
  ).toBeNull();
});
