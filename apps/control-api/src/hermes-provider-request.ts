import { AgentModelPrice, type AgentProviderName } from "@godseye/contracts";
import type { AgentProviderRequest } from "../../../packages/core/src/agents-provider.js";

export const bindingProvider = (binding: { provider?: AgentProviderName }) =>
  binding.provider ?? "openai";
/** Subscription billing (OpenAI "Sign in with ChatGPT" plan usage) is never priced per token. */
export const isSubscriptionProfile = (profile: AgentProviderRequest["profile"]) =>
  profile.billing === "subscription";
/**
 * A start needs a valid frozen price. Only tasks admitted before ADR-026 (OpenAI gpt-6-luna, no
 * price, API billing) may start without one: the broker maps that legacy shape to its historical
 * rates. A subscription task must carry no price and must be OpenAI: neither shape is mistaken
 * for the other.
 */
export function hasAdmittedPrice(request: Pick<AgentProviderRequest, "price" | "profile">) {
  if (isSubscriptionProfile(request.profile))
    return (
      bindingProvider(request.profile) === "openai" &&
      (request.price === undefined || request.price === null)
    );
  if (request.price === undefined || request.price === null)
    return bindingProvider(request.profile) === "openai" && request.profile.model === "gpt-6-luna";
  return AgentModelPrice.safeParse(request.price).success;
}
/**
 * The request JSON the broker reads: priced and subscription requests always name their provider;
 * an unpriced legacy request keeps its historical shape (no provider, no price, no billing) so the
 * broker applies the legacy rates.
 */
export function brokerRequest(request: AgentProviderRequest): AgentProviderRequest {
  if (request.price || isSubscriptionProfile(request.profile)) {
    return {
      ...request,
      profile: { ...request.profile, provider: bindingProvider(request.profile) },
    };
  }
  const { provider: _provider, billing: _billing, ...profile } = request.profile;
  return { ...request, profile: profile as AgentProviderRequest["profile"] };
}
