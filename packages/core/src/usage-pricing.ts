import type { PutUsagePriceInput, UsageCategoriesView } from "@godseye/contracts";
import { DomainError } from "./errors.js";

const CATEGORIES = ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const;
type PricedRates = Pick<PutUsagePriceInput, "ratesMicrosPerMillion" | "longContext">;

/** Prompt tokens that decide the long-context tier: every input category, cache included. */
export function promptTokens(counts: UsageCategoriesView): number | null {
  const { input, cacheRead, cacheWrite } = counts;
  if (input === null || cacheRead === null || cacheWrite === null) return null;
  return input + cacheRead + cacheWrite;
}

/**
 * Rates that apply to one request. Past a long-context threshold the provider bills the whole
 * request at the higher tier; an unknown prompt size cannot pick a tier, so it stays unknown when
 * a tier exists.
 */
export function applicableRates(
  counts: UsageCategoriesView,
  price: PricedRates,
): UsageCategoriesView | null {
  if (!price.longContext) return price.ratesMicrosPerMillion;
  const prompt = promptTokens(counts);
  if (prompt === null) return null;
  return prompt > price.longContext.aboveInputTokens
    ? price.longContext.ratesMicrosPerMillion
    : price.ratesMicrosPerMillion;
}

/**
 * Each category is exclusive; rounding happens once (upwards) on the summed rational value. A
 * category with a zero count needs no rate; a non-zero count without a rate leaves the estimate
 * unknown rather than inventing a price. Accepts a bare rate table or a full price document.
 */
export function estimateUsage(
  counts: UsageCategoriesView,
  price: UsageCategoriesView | PricedRates,
): number | null {
  const rates = "ratesMicrosPerMillion" in price ? applicableRates(counts, price) : price;
  if (rates === null) return null;
  let numerator = 0n;
  for (const category of CATEGORIES) {
    const count = counts[category],
      rate = rates[category];
    if (count === null) return null;
    if (!Number.isSafeInteger(count) || count < 0)
      throw new DomainError("INVALID_INPUT", "Invalid usage arithmetic", 400);
    if (count === 0) continue;
    if (rate === null) return null;
    if (!Number.isSafeInteger(rate) || rate < 0)
      throw new DomainError("INVALID_INPUT", "Invalid usage arithmetic", 400);
    numerator += BigInt(count) * BigInt(rate);
  }
  const total = (numerator + 999999n) / 1000000n;
  if (total > BigInt(Number.MAX_SAFE_INTEGER))
    throw new DomainError("USAGE_OVERFLOW", "Usage estimate exceeds safe integer capacity", 409);
  return Number(total);
}
