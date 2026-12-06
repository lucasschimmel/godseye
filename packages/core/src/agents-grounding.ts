import { AGENT_DEFAULTS, type AgentChatGrounding } from "@godseye/contracts";
import type { DatabaseAccess } from "@godseye/store";
import {
  composeGroundedInput,
  containsGroundingMarker,
  fitBlock,
  groundingOverhead,
} from "./agents-grounding-pack.js";
import { type GroundingSources, platformPack, securityPack } from "./agents-grounding-sources.js";
import { DomainError } from "./errors.js";

export { parseGroundedInput } from "./agents-grounding-pack.js";
/**
 * Deterministic Hermes grounding (ADR-024): before admission, read-only platform data is
 * rendered as a delimited UNTRUSTED DATA block appended to the owner's message. The composed
 * text is the task input that gets frozen and hashed, so replay and idempotency stay exact.
 */
export type {
  GroundingSecuritySource,
  GroundingSources,
  GroundingWatchSource,
} from "./agents-grounding-sources.js";
export { buildTriagePrompt, extractAnalysis } from "./agents-grounding-triage.js";

/** Refuse owner text that embeds the reserved context delimiters (it could spoof a pack). */
export function assertUngroundedMessage(message: string) {
  if (containsGroundingMarker(message))
    throw new DomainError("INVALID_INPUT", "Message contains a reserved context delimiter", 422);
}

/** Compose the model input for a chat turn; `none` returns the message unchanged. */
export async function groundChatInput(
  db: DatabaseAccess,
  sources: GroundingSources,
  message: string,
  mode: AgentChatGrounding,
  maxInputBytes: number = AGENT_DEFAULTS.maxInputBytes,
): Promise<string> {
  assertUngroundedMessage(message);
  if (mode === "none") return message;
  const pack =
    mode === "security" ? await securityPack(sources, message) : await platformPack(db, sources);
  const budget = maxInputBytes - groundingOverhead(message);
  const fitted = budget > 0 ? fitBlock(pack, budget) : null;
  if (!fitted)
    throw new DomainError("INVALID_INPUT", "Message leaves no room for grounding context", 422);
  return composeGroundedInput(message, fitted.block);
}
