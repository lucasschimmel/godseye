import {
  AGENT_PROVIDERS,
  AGENT_SUBSCRIPTION_MODELS,
  type AgentBillingMode,
  type AgentLimitsInput,
  type AgentModelPriceView,
  type AgentProviderName,
  type AgentSubscriptionModelOptionView,
  agentBillingAllowed,
  agentSubscriptionModelAllowed,
} from "@godseye/contracts";
import type { DatabaseAccess } from "@godseye/store";
import { agentProvider, assertAffordable, requireModelPrice } from "./agents-pricing.js";
import { DomainError } from "./errors.js";

interface BillingProfile {
  provider?: AgentProviderName;
  billing?: AgentBillingMode;
}
/** Profiles, snapshots and tasks written before billing modes carry none: they used an API key. */
export const agentBilling = (profile: BillingProfile): AgentBillingMode => profile.billing ?? "api";
export const isSubscriptionBilling = (profile: BillingProfile) =>
  agentBilling(profile) === "subscription";
/**
 * Money reserved by a Hermes plan, grant and settlement. Subscription usage is included in the
 * owner's plan, so it reserves nothing; request, concurrency, turn and time limits still apply.
 */
export const agentReservationMicros = (
  profile: BillingProfile & { limits: Pick<AgentLimitsInput, "maxCostMicros"> },
) => (isSubscriptionBilling(profile) ? 0 : profile.limits.maxCostMicros);
/** The exact `agent.run` command marker of a subscription plan (absent for API billing). */
export const agentRunBilling = (profile: BillingProfile) =>
  isSubscriptionBilling(profile) ? { billing: "subscription" as const } : {};

/** Refuses a billing mode the provider does not allow, and subscription models off the allowlist. */
export function assertBillingSupported(
  provider: AgentProviderName,
  billing: AgentBillingMode,
  model: string,
) {
  if (!agentBillingAllowed(provider, billing))
    throw new DomainError(
      "AGENT_BILLING_UNSUPPORTED",
      "This provider does not allow this billing mode",
      422,
    );
  if (billing === "subscription" && !agentSubscriptionModelAllowed(provider, model))
    throw new DomainError(
      "AGENT_SUBSCRIPTION_MODEL_UNSUPPORTED",
      "This model is not on the reviewed subscription allowlist",
      422,
    );
}

/**
 * Profile configuration and admission rule. API billing requires a reviewed, unexpired and
 * affordable price exactly as before (ADR-026); subscription billing freezes no price.
 */
export async function admissionPrice(
  tx: DatabaseAccess,
  profile: BillingProfile & { model: string; limits: AgentLimitsInput },
  now: Date,
): Promise<AgentModelPriceView | null> {
  const provider = agentProvider(profile);
  const billing = agentBilling(profile);
  assertBillingSupported(provider, billing, profile.model);
  if (billing === "subscription") return null;
  const price = await requireModelPrice(tx, provider, profile.model, now);
  assertAffordable(profile.limits, price);
  return price;
}

/** Selectable subscription pairs, in the fixed provider order. */
export const subscriptionCatalog = (): AgentSubscriptionModelOptionView[] =>
  AGENT_PROVIDERS.flatMap((provider) =>
    AGENT_SUBSCRIPTION_MODELS[provider].map((model) => ({ provider, model })),
  );
