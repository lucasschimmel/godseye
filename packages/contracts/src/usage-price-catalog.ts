import type { AgentProviderName } from "./agents.js";
import type { PutUsagePriceInput, UsageCategoriesView } from "./usage.js";

/**
 * Reviewed list prices shipped with this release (ADR-027). Every figure was read on the provider's
 * official pricing page on the review date; Standard tier, USD, micros per million tokens
 * (1 USD per million = 1_000_000). The owner applies the catalog through
 * `POST /usage/prices/catalog`; nothing is priced until then, and each entry expires so prices are
 * reviewed again. Rules applied to every entry:
 * - reasoning/thinking tokens are billed at the output rate;
 * - `cacheWrite` is null where the broker never requests cache writes or the page lists none
 *   (a zero count still estimates; a non-zero count leaves the estimate unknown);
 * - the long-context tier bills the whole request at the higher rates past the threshold, and the
 *   broker refuses prompts that could cross it, so reservations never use the lower tier wrongly;
 * - Batch, Flex, Priority/Fast, data-residency and regional uplifts are never requested by the
 *   brokers (service tier is forced to default) and are therefore not priced.
 */
export const USAGE_PRICE_CATALOG_REVISION = "catalog-2026-12-07";
const REVIEWED_AT = "2026-12-07T00:00:00.000Z";
const EXPIRES_AT = "2027-03-07T00:00:00.000Z";
const SOURCES: Record<AgentProviderName, string> = {
  openai: "https://developers.openai.com/api/docs/pricing",
  anthropic: "https://platform.claude.com/docs/en/about-claude/pricing",
  gemini: "https://aistudio.google.com/docs/pricing",
  mistral: "https://docs.mistral.ai/models",
  openrouter: "https://openrouter.ai/api/v1/models",
};

/** USD per million tokens, converted to integer micros once here. */
const usd = (value: number) => Math.round(value * 1_000_000);
type Rates = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
const rates = (r: Rates): UsageCategoriesView => ({
  input: usd(r.input),
  output: usd(r.output),
  cacheRead: r.cacheRead === undefined ? null : usd(r.cacheRead),
  cacheWrite: r.cacheWrite === undefined ? null : usd(r.cacheWrite),
  reasoning: usd(r.output),
});
interface Entry {
  provider: AgentProviderName;
  model: string;
  rates: Rates;
  /** Strictly above this many prompt tokens the long-context rates apply. */
  longContext?: { above: number; rates: Rates };
  cacheWriteTtl?: "5m";
  expiresAt?: string;
}
// OpenAI bills prompts over 272k input tokens at the long-context rates; OpenRouter's
// `min_prompt_tokens` overrides start at the threshold itself, hence `threshold - 1`.
const ENTRIES: Entry[] = [
  {
    provider: "openai",
    model: "gpt-6-luna",
    rates: { input: 0.1, output: 0.5, cacheRead: 0.01 },
    longContext: { above: 272_000, rates: { input: 0.2, output: 0.75, cacheRead: 0.02 } },
  },
  {
    provider: "openai",
    model: "gpt-6.1-terra",
    rates: { input: 1, output: 5, cacheRead: 0.05 },
    longContext: { above: 272_000, rates: { input: 2, output: 7.5, cacheRead: 0.1 } },
  },
  {
    provider: "openai",
    model: "gpt-6.2-sol",
    rates: { input: 2, output: 10, cacheRead: 0.1 },
    longContext: { above: 272_000, rates: { input: 4, output: 15, cacheRead: 0.2 } },
  },
  {
    provider: "openai",
    model: "gpt-6.2-astra",
    rates: { input: 8, output: 40, cacheRead: 0.4 },
    longContext: { above: 272_000, rates: { input: 16, output: 60, cacheRead: 0.8 } },
  },
  {
    provider: "openai",
    model: "gpt-5.4-mini",
    rates: { input: 0.75, output: 4.5, cacheRead: 0.075 },
  },
  {
    provider: "openai",
    model: "gpt-5.4-nano",
    rates: { input: 0.2, output: 1.25, cacheRead: 0.02 },
  },
  {
    provider: "anthropic",
    model: "claude-haiku-5-5",
    cacheWriteTtl: "5m",
    rates: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    longContext: {
      above: 100_000,
      rates: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
    },
  },
  {
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    cacheWriteTtl: "5m",
    rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  },
  {
    provider: "anthropic",
    model: "claude-opus-5-5",
    cacheWriteTtl: "5m",
    rates: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  },
  {
    provider: "anthropic",
    model: "claude-fable-5-2",
    cacheWriteTtl: "5m",
    rates: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  },
  { provider: "gemini", model: "gemini-4-carbon", rates: { input: 4, output: 20, cacheRead: 0.2 } },
  {
    provider: "gemini",
    model: "gemini-4-hydrogen",
    rates: { input: 1.5, output: 7.5, cacheRead: 0.075 },
  },
  // Google doubles Gemini 3.8 Flash on 2027-01-01: this price expires then and must be re-reviewed.
  {
    provider: "gemini",
    model: "gemini-3.8-flash",
    rates: { input: 0.75, output: 3.75, cacheRead: 0.075 },
    expiresAt: "2027-01-01T00:00:00.000Z",
  },
  // Mistral's marketing page shows $0.5/$1.5 for Large; the model page shows $0.7/$2.1. The higher
  // figure is kept so estimates and reservations stay conservative.
  {
    provider: "mistral",
    model: "mistral-large-4-0",
    rates: { input: 0.7, output: 2.1, cacheRead: 0.07 },
  },
  { provider: "mistral", model: "mistral-small-2603", rates: { input: 0.15, output: 0.6 } },
  {
    provider: "openrouter",
    model: "openai/gpt-6-luna",
    rates: { input: 0.1, output: 0.5, cacheRead: 0.01 },
    longContext: { above: 271_999, rates: { input: 0.2, output: 0.75, cacheRead: 0.02 } },
  },
  {
    provider: "openrouter",
    model: "anthropic/claude-haiku-5.5",
    rates: { input: 0.1, output: 0.5, cacheRead: 0.01 },
    longContext: { above: 99_999, rates: { input: 0.5, output: 2.5, cacheRead: 0.05 } },
  },
  {
    provider: "openrouter",
    model: "anthropic/claude-sonnet-5.5",
    rates: { input: 2, output: 10, cacheRead: 0.1 },
  },
  {
    provider: "openrouter",
    model: "google/gemini-4-carbon",
    rates: { input: 4, output: 20, cacheRead: 0.2 },
  },
  {
    provider: "openrouter",
    model: "mistralai/mistral-large-4-0",
    rates: { input: 0.7, output: 2.1, cacheRead: 0.07 },
  },
  {
    provider: "openrouter",
    model: "deepseek/deepseek-v4.1-flash",
    rates: { input: 0.05, output: 0.48, cacheRead: 0.018 },
  },
  {
    provider: "openrouter",
    model: "x-ai/grok-4.7",
    rates: { input: 2, output: 6, cacheRead: 0.5 },
    longContext: { above: 199_999, rates: { input: 4, output: 12 } },
  },
];

/** The catalog as price documents, in the exact shape `POST /usage/prices` accepts. */
export const USAGE_PRICE_CATALOG: readonly PutUsagePriceInput[] = ENTRIES.map((entry) => ({
  ...(entry.cacheWriteTtl ? { cacheWriteTtl: entry.cacheWriteTtl } : {}),
  ...(entry.longContext
    ? {
        longContext: {
          aboveInputTokens: entry.longContext.above,
          ratesMicrosPerMillion: rates(entry.longContext.rates),
        },
      }
    : {}),
  provider: entry.provider,
  model: entry.model,
  currency: "USD" as const,
  revision: USAGE_PRICE_CATALOG_REVISION,
  source: SOURCES[entry.provider],
  reviewedAt: REVIEWED_AT,
  expiresAt: entry.expiresAt ?? EXPIRES_AT,
  ratesMicrosPerMillion: rates(entry.rates),
}));
