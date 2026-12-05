import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { z } from "zod";
import { DeliveryQualificationObservation } from "../../../../packages/core/src/delivery-evidence.js";
import { readPrivateJson } from "../private-json.js";

const Envelope = z
  .object({
    payload: z
      .string()
      .min(1)
      .max(8192)
      .regex(/^[A-Za-z0-9_-]+$/),
    signature: z
      .string()
      .length(86)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();

export function verifyDeliveryReceipt(raw: unknown, key: KeyObject) {
  const envelope = Envelope.parse(raw);
  const bytes = Buffer.from(envelope.payload, "base64url");
  const signature = Buffer.from(envelope.signature, "base64url");
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, bytes, key, signature)) return null;
  return DeliveryQualificationObservation.parse(JSON.parse(bytes.toString("utf8")));
}

/** The operator's independent signer owns the private key; the controller only verifies receipts. */
export function deliveryQualificationReceipt(publicKeyPem: string, path: string) {
  const key = createPublicKey(publicKeyPem);
  if (key.asymmetricKeyType !== "ed25519")
    throw new Error("Delivery qualification requires an Ed25519 key");
  return async () => {
    try {
      return verifyDeliveryReceipt(readPrivateJson(path), key);
    } catch {
      return null;
    }
  };
}
