import { randomUUID } from "node:crypto";
import {
  AGENT_PROVIDERS,
  AgentModelPrice,
  PutUsagePrice,
  USAGE_PRICE_CATALOG,
  USAGE_PRICE_CATALOG_REVISION,
  type UsageCategoriesView,
} from "@godseye/contracts";
import { schema } from "@godseye/store";
import { describe, expect, it } from "vitest";
import { assertAffordable, modelCatalog } from "../packages/core/src/agents-pricing.js";
import { UsageEngine } from "../packages/core/src/usage.js";
import { estimateUsage } from "../packages/core/src/usage-pricing.js";
import { agentsFixture } from "./helpers/agents-fixture.js";

const counts = (change: Partial<UsageCategoriesView> = {}): UsageCategoriesView => ({
  input: 1000,
  output: 100,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  ...change,
});

async function catalogFixture(at = "2026-12-10T00:00:00.000Z") {
  const f = await agentsFixture();
  const gap = Date.parse(at) - f.clock.now().getTime();
  if (gap > 0) f.clock.advance(gap);
  await f.store.db.delete(schema.usagePrices);
  const usage = new UsageEngine(f.store, { now: f.clock.now });
  const apply = (revision = USAGE_PRICE_CATALOG_REVISION, key = randomUUID()) =>
    usage.applyPriceCatalog(f.freshOwner(), { revision }, key);
  return { ...f, usage, apply };
}

describe("ADR-027 reviewed price catalog", () => {
  it("ships one valid, current price document per provider and model", () => {
    const pairs = new Set<string>();
    for (const price of USAGE_PRICE_CATALOG) {
      expect(PutUsagePrice.safeParse(price).success).toBe(true);
      expect(price.revision).toBe(USAGE_PRICE_CATALOG_REVISION);
      expect(price.ratesMicrosPerMillion.input).toBeGreaterThan(0);
      expect(price.ratesMicrosPerMillion.output).toBeGreaterThan(0);
      // Reasoning tokens bill at the output rate for every provider.
      expect(price.ratesMicrosPerMillion.reasoning).toBe(price.ratesMicrosPerMillion.output);
      expect(Date.parse(price.expiresAt)).toBeGreaterThan(Date.parse(price.reviewedAt));
      pairs.add(`${price.provider}/${price.model}`);
    }
    expect(pairs.size).toBe(USAGE_PRICE_CATALOG.length);
    for (const provider of AGENT_PROVIDERS)
      expect(USAGE_PRICE_CATALOG.some((p) => p.provider === provider)).toBe(true);
    const luna = USAGE_PRICE_CATALOG.find(
      (p) => p.provider === "openai" && p.model === "gpt-6-luna",
    );
    expect(luna?.ratesMicrosPerMillion).toMatchObject({ input: 100_000, output: 500_000 });
    expect(luna?.longContext?.aboveInputTokens).toBe(272_000);
  });

  it("refuses long-context rates below the standard ones", () => {
    const [price] = USAGE_PRICE_CATALOG.filter((p) => p.longContext);
    if (!price?.longContext) throw new Error("catalog has a long-context entry");
    const cheaper = {
      ...price,
      longContext: {
        ...price.longContext,
        ratesMicrosPerMillion: { ...price.longContext.ratesMicrosPerMillion, input: 1 },
      },
    };
    expect(PutUsagePrice.safeParse(cheaper).success).toBe(false);
  });

  it("applies the catalog once, idempotently, and exposes it as the model catalog", async () => {
    const f = await catalogFixture();
    const first = await f.apply();
    expect(first.prices).toHaveLength(USAGE_PRICE_CATALOG.length);
    const again = await f.apply();
    expect(again.prices.map((p) => p.id)).toEqual(first.prices.map((p) => p.id));
    const options = await modelCatalog(f.store.db, f.clock.now());
    expect(options).toHaveLength(USAGE_PRICE_CATALOG.length);
    const haiku = options.find((o) => o.provider === "anthropic" && o.model === "claude-haiku-5-5");
    expect(haiku).toMatchObject({
      inputMicrosPerMillion: 100_000,
      outputMicrosPerMillion: 500_000,
      longContextAboveTokens: 100_000,
    });
  });

  it("refuses another catalog revision and an expired catalog", async () => {
    const f = await catalogFixture();
    await expect(f.apply("catalog-1999-01-01")).rejects.toMatchObject({
      code: "PRICE_CATALOG_REVISION",
    });
    const late = await catalogFixture("2027-06-01T00:00:00.000Z");
    await expect(late.apply()).rejects.toMatchObject({ code: "PRICE_CATALOG_EXPIRED" });
  });

  it("skips entries that already expired, such as Gemini 3.8 Flash after its price change", async () => {
    const f = await catalogFixture("2027-01-02T00:00:00.000Z");
    const applied = await f.apply();
    expect(applied.prices.some((p) => p.price.model === "gemini-3.8-flash")).toBe(false);
    expect(applied.prices.length).toBe(USAGE_PRICE_CATALOG.length - 1);
  });
});

describe("ADR-027 estimate method", () => {
  const haiku = USAGE_PRICE_CATALOG.find((p) => p.model === "claude-haiku-5-5");
  if (!haiku) throw new Error("catalog lists claude-haiku-5-5");

  it("needs no rate for a category with a zero count", () => {
    const price = {
      ratesMicrosPerMillion: {
        input: 100_000,
        output: 500_000,
        cacheRead: null,
        cacheWrite: null,
        reasoning: null,
      },
    };
    // 1000 * 0.1 + 100 * 0.5 = 150 micros, rounded up once.
    expect(estimateUsage(counts(), price)).toBe(150);
    expect(estimateUsage(counts({ cacheRead: 10 }), price)).toBeNull();
    expect(estimateUsage(counts({ reasoning: 5 }), price)).toBeNull();
  });

  it("bills the whole request at the long-context tier past the threshold, cache included", () => {
    expect(estimateUsage(counts({ input: 100_000 }), haiku)).toBe(10_050);
    // 99_000 input + 2_000 cache reads crosses 100k: every category uses the higher rates.
    expect(estimateUsage(counts({ input: 99_000, cacheRead: 2_000 }), haiku)).toBe(
      Math.ceil((99_000 * 500_000 + 2_000 * 50_000 + 100 * 2_500_000) / 1_000_000),
    );
  });

  it("stays unknown when the prompt size cannot pick a tier", () => {
    expect(estimateUsage(counts({ cacheRead: null }), haiku)).toBeNull();
  });
});

describe("ADR-027 admission bound", () => {
  it("refuses a long-context threshold the fixed broker overhead already exceeds", () => {
    const price = AgentModelPrice.parse({
      priceId: randomUUID(),
      inputMicrosPerMillion: 100_000,
      outputMicrosPerMillion: 500_000,
      longContextAboveTokens: 4096,
    });
    expect(() =>
      assertAffordable({ maxCostMicros: 100_000, maxOutputTokens: 1000 }, price),
    ).toThrow(expect.objectContaining({ code: "AGENT_MODEL_UNAFFORDABLE" }));
    expect(() =>
      assertAffordable(
        { maxCostMicros: 100_000, maxOutputTokens: 1000 },
        { ...price, longContextAboveTokens: 100_000 },
      ),
    ).not.toThrow();
  });
});
