import { randomUUID } from "node:crypto";
import { schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agentCatalogProviders,
  agentModelCatalog,
  agentModelLabel,
  agentProviderLabels,
  agentProviderModels,
  agentProviderNotes,
  parseAgentProvider,
} from "../apps/console/src/components/agents-labels.js";
import { createHermesProvider } from "../apps/control-api/src/hermes-provider.js";
import { hermesBindingsPath } from "../apps/control-api/src/hermes-provider-config.js";
import { agentDestination } from "../packages/core/src/agents-pricing.js";
import { profileHash } from "../packages/core/src/agents-state.js";
import { fingerprint } from "../packages/core/src/journal.js";
import { type AgentsFixture, agentsFixture } from "./helpers/agents-fixture.js";
import { seedModelPrice } from "./helpers/agents-pricing.js";

describe("multi-provider Hermes profiles (ADR-026)", () => {
  let f: AgentsFixture;
  beforeEach(async () => {
    f = await agentsFixture();
  });
  afterEach(async () => {
    await f.store.close();
  });

  it("refuses a provider/model pair without a reviewed, unexpired price", async () => {
    await expect(f.create({ model: "gpt-unreviewed" })).rejects.toMatchObject({
      code: "AGENT_MODEL_UNPRICED",
      status: 409,
    });
    // The OpenAI price does not admit the same model name under another provider.
    await expect(f.create({ provider: "anthropic" })).rejects.toMatchObject({
      code: "AGENT_MODEL_UNPRICED",
    });
    await seedModelPrice(f.store, {
      provider: "mistral",
      model: "mistral-expired",
      expiresAt: "2021-01-01T00:00:00.000Z",
    });
    await seedModelPrice(f.store, { provider: "gemini", model: "gemini-no-rate", output: null });
    await expect(f.create({ provider: "mistral", model: "mistral-expired" })).rejects.toMatchObject(
      { code: "AGENT_MODEL_UNPRICED" },
    );
    await expect(f.create({ provider: "gemini", model: "gemini-no-rate" })).rejects.toMatchObject({
      code: "AGENT_MODEL_UNPRICED",
    });
    const overview = await f.infrastructure.agents.overview(f.freshOwner());
    expect(overview.profiles).toHaveLength(0);
    expect(overview.catalog.map((o) => `${o.provider}/${o.model}`)).toEqual(["openai/gpt-6-luna"]);
  });

  it("admits a priced Anthropic profile and freezes price, provider and destination", async () => {
    const price = await seedModelPrice(f.store, {
      provider: "anthropic",
      model: "claude-haiku-5-5",
      input: 100_000,
      output: 1_000_000,
    });
    const profile = await f.create({ provider: "anthropic", model: "claude-haiku-5-5" });
    expect(profile).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5" });
    const task = await f.launch(profile.id, profile.revision);
    const [plan] = await f.store.db
      .select()
      .from(schema.executionPlans)
      .where(eq(schema.executionPlans.adapterId, "local.hermes"));
    expect(plan?.destinations).toEqual(["api.anthropic.com"]);
    await f.work();
    const [request] = f.provider.submissions;
    expect(request?.taskId).toBe(task.id);
    expect(request?.profile.provider).toBe("anthropic");
    expect(request?.price).toEqual({
      priceId: price.id,
      inputMicrosPerMillion: 100_000,
      outputMicrosPerMillion: 1_000_000,
    });
    const overview = await f.infrastructure.agents.overview(f.freshOwner());
    expect(overview.catalog.map((o) => o.provider)).toEqual(["openai", "anthropic"]);
  });

  it("re-checks the price at admission", async () => {
    const price = await seedModelPrice(f.store, { provider: "openrouter", model: "vendor/model" });
    const profile = await f.create({ provider: "openrouter", model: "vendor/model" });
    await f.store.db
      .update(schema.usagePrices)
      .set({
        metadata: { ...price, price: { ...price.price, expiresAt: "2021-01-01T00:00:00.000Z" } },
      })
      .where(eq(schema.usagePrices.id, price.id));
    await expect(f.launch(profile.id, profile.revision)).rejects.toMatchObject({
      code: "AGENT_MODEL_UNPRICED",
    });
    expect(f.provider.submissions).toHaveLength(0);
  });

  it("keeps OpenAI profiles, hashes and destinations unchanged", async () => {
    const profile = await f.create();
    expect(profile.provider).toBe("openai");
    const [row] = await f.store.db
      .select()
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, profile.id));
    if (!row) throw new Error("Missing profile row");
    const { provider: _provider, ...legacy } = row;
    expect(row.hash).toBe(
      fingerprint({
        id: legacy.id,
        projectId: legacy.projectId,
        environmentId: legacy.environmentId,
        role: legacy.role,
        model: legacy.model,
        limits: legacy.limits,
        revision: legacy.revision,
        projectRevision: legacy.projectRevision,
        environmentRevision: legacy.environmentRevision,
        skill: legacy.skill,
      }),
    );
    expect(profileHash({ ...row, provider: "gemini" }, row.toolPolicy)).not.toBe(row.hash);
    expect(agentDestination({})).toBe("api.openai.com");
    expect(agentDestination({ provider: "gemini" })).toBe("generativelanguage.googleapis.com");
    await f.launch(profile.id, profile.revision);
    const [plan] = await f.store.db
      .select()
      .from(schema.executionPlans)
      .where(eq(schema.executionPlans.adapterId, "local.hermes"));
    expect(plan?.destinations).toEqual(["api.openai.com"]);
  });
});

describe("Hermes provider bindings by provider", () => {
  const scope = {
    projectId: randomUUID(),
    environmentId: randomUUID(),
    role: "operations" as const,
  };
  const apiKey = (seed: string) => `fixture-${seed}-${"k".repeat(24)}`;
  const profile = (provider: "openai" | "anthropic" | "gemini") =>
    ({
      ...scope,
      provider,
      tools: [],
      limits: {
        maxOutputTokens: 1024,
        timeoutSeconds: 5,
        maxCostMicros: 10000,
        maxTurns: 1,
        maxRequests: 1,
      },
    }) as unknown as Parameters<ReturnType<typeof createHermesProvider>["supports"]>[0];

  it("selects a binding by project, environment, role and provider", () => {
    const provider = createHermesProvider({
      bindings: [
        { ...scope, apiKey: apiKey("openai") },
        { ...scope, apiKey: apiKey("anthropic"), provider: "anthropic" },
      ],
    });
    expect(provider.supports(profile("openai"))).toBe(true);
    expect(provider.supports(profile("anthropic"))).toBe(true);
    expect(provider.supports(profile("gemini"))).toBe(false);
  });

  it("serves a platform profile only from a key bound as platform (ADR-028)", () => {
    const platform: ReturnType<typeof profile> = { ...profile("openai"), scope: "platform" };
    const environmentKeyOnly = createHermesProvider({
      bindings: [{ ...scope, apiKey: apiKey("environment") }],
    });
    const platformKeyOnly = createHermesProvider({
      bindings: [{ ...scope, scope: "platform", apiKey: apiKey("platform") }],
    });

    expect([
      environmentKeyOnly.supports(platform),
      environmentKeyOnly.supports(profile("openai")),
    ]).toEqual([false, true]);
    expect([
      platformKeyOnly.supports(platform),
      platformKeyOnly.supports(profile("openai")),
    ]).toEqual([true, false]);
  });

  it("accepts one environment key and one platform key on the same anchor", () => {
    expect(() =>
      createHermesProvider({
        bindings: [
          { ...scope, apiKey: apiKey("environment") },
          { ...scope, scope: "platform", apiKey: apiKey("platform") },
        ],
      }),
    ).not.toThrow();
  });

  it("refuses a duplicate binding only within one provider", () => {
    expect(() =>
      createHermesProvider({
        bindings: [
          { ...scope, apiKey: apiKey("a"), provider: "mistral" },
          { ...scope, apiKey: apiKey("b"), provider: "mistral" },
        ],
      }),
    ).toThrow("Duplicate scoped Hermes binding");
  });

  it("refuses to start a request without an admitted price", async () => {
    const provider = createHermesProvider({ bindings: [{ ...scope, apiKey: apiKey("openai") }] });
    await expect(
      provider.submit(
        {
          taskId: randomUUID(),
          profile: profile("openai"),
          input: "x",
          correlationId: randomUUID(),
          providerRunId: null,
          deadline: new Date().toISOString(),
        },
        { signal: new AbortController().signal, assertActive: async () => undefined },
      ),
    ).rejects.toThrow("Hermes request has no admitted price");
  });

  it("reads per-provider rendered files next to the OpenAI file", () => {
    const base = "/run/godseye-bindings/hermes-bindings.json";
    expect(hermesBindingsPath(base, "openai")).toBe(base);
    expect(hermesBindingsPath(base, "anthropic").replaceAll("\\", "/")).toBe(
      "/run/godseye-bindings/hermes-anthropic-bindings.json",
    );
  });
});

describe("console provider labels", () => {
  const option = (
    provider: "openai" | "anthropic" | "openrouter",
    model: string,
    days: number,
  ) => ({
    provider,
    model,
    priceId: randomUUID(),
    inputMicrosPerMillion: 1,
    outputMicrosPerMillion: 1,
    expiresAt: new Date(Date.parse("2026-12-06T00:00:00Z") + days * 86_400_000).toISOString(),
  });

  it("offers only unexpired priced pairs, grouped by provider in a fixed order", () => {
    const now = Date.parse("2026-12-06T00:00:00Z");
    const catalog = agentModelCatalog(
      [
        option("openrouter", "vendor/model", 3),
        option("anthropic", "claude-old", -1),
        option("openai", "gpt-6-luna", 10),
      ],
      now,
    );
    expect(agentCatalogProviders(catalog)).toEqual(["openai", "openrouter"]);
    expect(agentProviderModels(catalog, "openrouter")).toEqual(["vendor/model"]);
    expect(agentProviderModels(catalog, "anthropic")).toEqual([]);
  });

  it("labels providers in French and warns about OpenRouter routing", () => {
    expect(Object.values(agentProviderLabels)).toEqual([
      "OpenAI",
      "Anthropic",
      "Google Gemini",
      "Mistral",
      "OpenRouter",
    ]);
    expect(agentProviderNotes.openrouter).toContain("tiers");
    expect(agentProviderNotes.openai).toBeUndefined();
    expect(agentModelLabel({ provider: "gemini", model: "gemini-x" })).toBe(
      "Google Gemini · gemini-x",
    );
    expect(parseAgentProvider("mistral")).toBe("mistral");
    expect(parseAgentProvider("azure")).toBeUndefined();
  });
});
