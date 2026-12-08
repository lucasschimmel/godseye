import { randomUUID } from "node:crypto";
import { AgentModelPrice, ModelLabel, PutUsagePrice } from "@godseye/contracts";
import { schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { brokerRequest, hasAdmittedPrice } from "../apps/control-api/src/hermes-provider.js";
import { assertAffordable } from "../packages/core/src/agents-pricing.js";
import type { AgentProviderRequest } from "../packages/core/src/agents-provider.js";
import { type AgentsFixture, agentsFixture } from "./helpers/agents-fixture.js";
import { seedModelPrice } from "./helpers/agents-pricing.js";
import { attemptIntent, e08UsageFixture } from "./helpers/e08-usage.js";

describe("ADR-026 affordability", () => {
  let f: AgentsFixture | undefined;
  afterEach(async () => {
    await f?.store.close();
    f = undefined;
  });

  it("matches the broker arithmetic: output allowance plus 8192 input tokens must leave a remainder", () => {
    const price = { priceId: randomUUID(), inputMicrosPerMillion: 1, outputMicrosPerMillion: 1 };
    // ceil(1024 * 1 / 1e6) = 1 and ceil(8192 * 1 / 1e6) = 1: 3 micros leave 1.
    expect(() =>
      assertAffordable({ maxCostMicros: 3, maxOutputTokens: 1024 }, price),
    ).not.toThrow();
    expect(() => assertAffordable({ maxCostMicros: 2, maxOutputTokens: 1024 }, price)).toThrow(
      expect.objectContaining({ code: "AGENT_MODEL_UNAFFORDABLE", status: 422 }),
    );
  });

  it("refuses an unaffordable profile at creation and configuration", async () => {
    f = await agentsFixture();
    await seedModelPrice(f.store, {
      provider: "anthropic",
      model: "claude-costly",
      input: 1_000_000,
      output: 9_000_000_000,
    });
    await expect(f.create({ provider: "anthropic", model: "claude-costly" })).rejects.toMatchObject(
      {
        code: "AGENT_MODEL_UNAFFORDABLE",
        status: 422,
      },
    );
    const profile = await f.create();
    await expect(
      f.infrastructure.agents.configureProfile(
        f.freshOwner(),
        profile.id,
        {
          provider: "anthropic",
          model: "claude-costly",
          limits: profile.limits,
          expectedRevision: profile.revision,
          expectedProjectRevision: profile.projectRevision,
          expectedEnvironmentRevision: profile.environmentRevision,
        },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "AGENT_MODEL_UNAFFORDABLE" });
  });

  it("re-checks affordability at admission against the current reviewed price", async () => {
    f = await agentsFixture();
    const profile = await f.create();
    await seedModelPrice(f.store, {
      reviewedAt: "2021-01-01T00:00:00.000Z",
      input: 1_000_000,
      output: 9_000_000_000,
    });
    await expect(f.launch(profile.id, profile.revision)).rejects.toMatchObject({
      code: "AGENT_MODEL_UNAFFORDABLE",
    });
    expect(f.provider.submissions).toHaveLength(0);
  });
});

describe("ADR-026 contract bounds", () => {
  it("requires model labels to start with an alphanumeric character", () => {
    for (const model of ["gpt-6-luna", "vendor/model:free", "a", `a${"b".repeat(127)}`])
      expect(ModelLabel.safeParse(model).success).toBe(true);
    for (const model of [".hidden", "-flag", "/root", ":x", "", `a${"b".repeat(128)}`, "a b"])
      expect(ModelLabel.safeParse(model).success).toBe(false);
  });

  it("caps rates at 10,000,000,000 micros per million", () => {
    const price = (rate: number) => ({
      priceId: randomUUID(),
      inputMicrosPerMillion: rate,
      outputMicrosPerMillion: 1,
    });
    expect(AgentModelPrice.safeParse(price(10_000_000_000)).success).toBe(true);
    expect(AgentModelPrice.safeParse(price(10_000_000_001)).success).toBe(false);
    expect(AgentModelPrice.safeParse(price(0)).success).toBe(false);
  });

  it("refuses a usage price whose model label is malformed", () => {
    expect(
      PutUsagePrice.safeParse({
        provider: "mistral",
        model: "-bad",
        currency: "USD",
        revision: "r1",
        source: "fixture",
        reviewedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2027-01-01T00:00:00.000Z",
        ratesMicrosPerMillion: {
          input: 1,
          output: 1,
          cacheRead: null,
          cacheWrite: null,
          reasoning: null,
        },
      }).success,
    ).toBe(false);
  });
});

describe("ADR-026 legacy unpriced tasks", () => {
  const request = (
    provider: "openai" | "anthropic",
    model: string,
    price?: AgentProviderRequest["price"],
  ) =>
    ({
      taskId: randomUUID(),
      profile: { provider, model },
      input: "x",
      correlationId: randomUUID(),
      providerRunId: null,
      deadline: new Date().toISOString(),
      ...(price ? { price } : {}),
    }) as unknown as AgentProviderRequest;
  const price = { priceId: randomUUID(), inputMicrosPerMillion: 1, outputMicrosPerMillion: 1 };

  it("starts without a price only for OpenAI gpt-6-luna", () => {
    expect(hasAdmittedPrice(request("openai", "gpt-6-luna"))).toBe(true);
    expect(hasAdmittedPrice(request("openai", "gpt-other"))).toBe(false);
    expect(hasAdmittedPrice(request("anthropic", "gpt-6-luna"))).toBe(false);
    expect(hasAdmittedPrice(request("anthropic", "claude", price))).toBe(true);
    expect(
      hasAdmittedPrice(request("openai", "gpt-6-luna", { ...price, inputMicrosPerMillion: 0 })),
    ).toBe(false);
  });

  it("sends the legacy shape without provider, and priced requests with their provider", () => {
    expect(brokerRequest(request("openai", "gpt-6-luna")).profile).not.toHaveProperty("provider");
    const priced = brokerRequest(request("anthropic", "claude", price));
    expect(priced.profile.provider).toBe("anthropic");
    expect(priced.price).toEqual(price);
  });
});

describe("ADR-026 usage evidence uses the frozen admission price", () => {
  it("attaches the task's frozen priceId even when a newer price is published", async () => {
    const f = await e08UsageFixture();
    try {
      const frozen = await seedModelPrice(f.store);
      await f.store.db
        .update(schema.agentTasks)
        .set({
          price: {
            priceId: frozen.id,
            inputMicrosPerMillion: 100_000,
            outputMicrosPerMillion: 500_000,
          },
        })
        .where(eq(schema.agentTasks.id, f.task.id));
      await f.putPrice();
      const attempt = await f.record({
        sequence: 1,
        requestHash: attemptIntent.requestHash,
        state: "succeeded",
        categories: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        providerRequestId: null,
        streamed: false,
        providerReportedMicros: null,
      });
      expect(attempt?.priceId).toBe(frozen.id);
    } finally {
      await f.finish();
      await f.store.close();
    }
  });
});
