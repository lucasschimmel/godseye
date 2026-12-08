import {
  AGENT_PROVIDER_HOSTS,
  AGENT_PROVIDERS,
  type AgentLimitsInput,
  type AgentModelOptionView,
  AgentModelPrice,
  type AgentModelPriceView,
  type AgentProviderName,
  ModelLabel,
  type UsagePriceView,
} from "@godseye/contracts";
import { type DatabaseAccess, schema } from "@godseye/store";
import { DomainError } from "./errors.js";

/** Snapshots and requests written before ADR-026 carry no provider: they were OpenAI. */
export const agentProvider = (profile: { provider?: AgentProviderName }): AgentProviderName =>
  profile.provider ?? "openai";
/** The single egress destination a profile's grants and plans may name. */
export const agentDestination = (profile: { provider?: AgentProviderName }) =>
  AGENT_PROVIDER_HOSTS[agentProvider(profile)];

/** Latest reviewed, unexpired price for one (provider, model); the attempt journal uses the same rule. */
export function reviewedPrice(
  prices: UsagePriceView[],
  provider: string,
  model: string,
  now: Date,
): UsagePriceView | undefined {
  return prices
    .filter(
      (p) =>
        p.price.provider === provider &&
        p.price.model === model &&
        Date.parse(p.price.reviewedAt) <= now.getTime() &&
        Date.parse(p.price.expiresAt) > now.getTime(),
    )
    .sort(
      (a, b) => b.price.reviewedAt.localeCompare(a.price.reviewedAt) || a.id.localeCompare(b.id),
    )[0];
}

/** A price is usable for admission only with bounded positive input and output rates. */
function modelPrice(price: UsagePriceView | undefined): AgentModelPriceView | undefined {
  if (!price || !ModelLabel.safeParse(price.price.model).success) return undefined;
  const parsed = AgentModelPrice.safeParse({
    priceId: price.id,
    inputMicrosPerMillion: price.price.ratesMicrosPerMillion.input,
    outputMicrosPerMillion: price.price.ratesMicrosPerMillion.output,
    ...(price.price.longContext
      ? { longContextAboveTokens: price.price.longContext.aboveInputTokens }
      : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

/** Input tokens the broker reserves before any prompt (INPUT_OVERHEAD_TOKENS in the broker state). */
export const AGENT_INPUT_OVERHEAD_TOKENS = 8192;
const microsFor = (tokens: number, ratePerMillion: number) =>
  Number((BigInt(tokens) * BigInt(ratePerMillion) + 999_999n) / 1_000_000n);
/**
 * Refuses limits that can never afford one attempt: the broker keeps the output allowance and the
 * fixed input overhead out of the reservation and refuses when nothing remains for the prompt.
 */
export function assertAffordable(
  limits: Pick<AgentLimitsInput, "maxCostMicros" | "maxOutputTokens">,
  price: AgentModelPriceView,
) {
  const remaining =
    limits.maxCostMicros -
    microsFor(limits.maxOutputTokens, price.outputMicrosPerMillion) -
    microsFor(AGENT_INPUT_OVERHEAD_TOKENS, price.inputMicrosPerMillion);
  const threshold = price.longContextAboveTokens;
  if (remaining <= 0 || (threshold !== undefined && threshold <= AGENT_INPUT_OVERHEAD_TOKENS))
    throw new DomainError(
      "AGENT_MODEL_UNAFFORDABLE",
      "The reservation ceiling cannot afford one attempt at this model's price",
      422,
    );
}

async function allPrices(tx: DatabaseAccess) {
  return (await tx.select().from(schema.usagePrices)).map((row) => row.metadata);
}

/** Selectable (provider, model) pairs: no hardcoded list, only reviewed and unexpired prices. */
export async function modelCatalog(tx: DatabaseAccess, now: Date): Promise<AgentModelOptionView[]> {
  const prices = await allPrices(tx);
  const pairs = new Map(prices.map((p) => [`${p.price.provider}\n${p.price.model}`, p.price]));
  const options: AgentModelOptionView[] = [];
  for (const { provider, model } of pairs.values()) {
    const selected = reviewedPrice(prices, provider, model, now);
    const price = modelPrice(selected);
    if (selected && price)
      options.push({ ...price, provider, model, expiresAt: selected.price.expiresAt });
  }
  return options.sort(
    (a, b) =>
      AGENT_PROVIDERS.indexOf(a.provider) - AGENT_PROVIDERS.indexOf(b.provider) ||
      a.model.localeCompare(b.model),
  );
}

/** Refuses a provider/model pair without a reviewed, unexpired price (ADR-026). */
export async function requireModelPrice(
  tx: DatabaseAccess,
  provider: AgentProviderName,
  model: string,
  now: Date,
): Promise<AgentModelPriceView> {
  const price = modelPrice(reviewedPrice(await allPrices(tx), provider, model, now));
  if (!price)
    throw new DomainError(
      "AGENT_MODEL_UNPRICED",
      "This provider and model have no reviewed, unexpired price",
      409,
    );
  return price;
}
