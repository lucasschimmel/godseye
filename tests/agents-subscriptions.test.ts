import { randomUUID } from "node:crypto";
import {
  AGENT_PROVIDER_BILLING,
  AGENT_PROVIDERS,
  AGENT_SUBSCRIPTION_MODELS,
  AgentProfile,
  ConfigureAgentProfile,
  UsageAttempt,
} from "@godseye/contracts";
import { schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_SUBSCRIPTION_INCLUDED,
  agentBillingLabels,
  agentBillingModes,
  agentFormProviders,
  agentProfileBilling,
  agentSubscriptionModels,
  agentSubscriptionNotes,
} from "../apps/console/src/components/agents-labels.js";
import {
  brokerRequest,
  hasAdmittedPrice,
} from "../apps/control-api/src/hermes-provider-request.js";
import { type AgentsFixture, agentsFixture } from "./helpers/agents-fixture.js";

const SUBSCRIPTION_MODEL = "gpt-6.2-sol";

describe("billing modes per provider", () => {
  it("allows a subscription only for OpenAI, with a reviewed model allowlist", () => {
    expect(AGENT_PROVIDER_BILLING.openai).toEqual(["api", "subscription"]);
    for (const provider of AGENT_PROVIDERS.filter((p) => p !== "openai")) {
      expect(AGENT_PROVIDER_BILLING[provider]).toEqual(["api"]);
      expect(AGENT_SUBSCRIPTION_MODELS[provider]).toEqual([]);
    }
    expect(AGENT_SUBSCRIPTION_MODELS.openai).toContain(SUBSCRIPTION_MODEL);
    const configure = {
      model: SUBSCRIPTION_MODEL,
      limits: {
        maxOutputTokens: 64,
        timeoutSeconds: 5,
        maxCostMicros: 1000,
        maxTurns: 1,
        maxRequests: 1,
      },
      expectedRevision: 0,
      expectedProjectRevision: 0,
      expectedEnvironmentRevision: 0,
    };
    expect(ConfigureAgentProfile.safeParse({ ...configure, billing: "subscription" }).success).toBe(
      true,
    );
    expect(ConfigureAgentProfile.safeParse({ ...configure, billing: "plan" }).success).toBe(false);
  });

  it("keeps a profile view without billing valid (absent means api)", () => {
    const shape = AgentProfile.shape.billing;
    expect(shape.safeParse(undefined).success).toBe(true);
    expect(UsageAttempt.shape.billing.safeParse(undefined).success).toBe(true);
  });

  it("never mistakes a subscription request for a legacy unpriced API request", () => {
    const profile = {
      provider: "openai" as const,
      model: "gpt-6-luna",
    } as unknown as Parameters<typeof hasAdmittedPrice>[0]["profile"];
    const subscription = { ...profile, billing: "subscription" as const };
    const price = {
      priceId: randomUUID(),
      inputMicrosPerMillion: 1,
      outputMicrosPerMillion: 1,
    };
    expect(hasAdmittedPrice({ profile })).toBe(true);
    expect(hasAdmittedPrice({ profile: subscription })).toBe(true);
    expect(hasAdmittedPrice({ profile: subscription, price })).toBe(false);
    expect(
      hasAdmittedPrice({ profile: { ...subscription, provider: "anthropic" }, price: undefined }),
    ).toBe(false);
    const base = {
      taskId: randomUUID(),
      input: "x",
      correlationId: randomUUID(),
      providerRunId: null,
      deadline: new Date().toISOString(),
    };
    // A legacy request drops provider and billing; a subscription request keeps both.
    expect(brokerRequest({ ...base, profile }).profile).not.toHaveProperty("provider");
    expect(brokerRequest({ ...base, profile: subscription }).profile).toMatchObject({
      provider: "openai",
      billing: "subscription",
    });
  });
});

describe("console billing labels", () => {
  it("offers subscription billing only for OpenAI, with French caveats", () => {
    expect(agentBillingLabels).toEqual({ api: "Clé API", subscription: "Abonnement ChatGPT" });
    expect(agentBillingModes("openai")).toEqual(["api", "subscription"]);
    expect(agentBillingModes("anthropic")).toEqual(["api"]);
    const subscriptions = AGENT_SUBSCRIPTION_MODELS.openai.map((model) => ({
      provider: "openai" as const,
      model,
    }));
    expect(agentFormProviders([], subscriptions)).toEqual(["openai"]);
    expect(agentSubscriptionModels(subscriptions, "openai")).toContain(SUBSCRIPTION_MODEL);
    expect(agentSubscriptionNotes.join(" ")).toContain("Anthropic");
    expect(agentSubscriptionNotes.join(" ")).toContain("auto-hébergée");
    expect(AGENT_SUBSCRIPTION_INCLUDED).toBe("inclus dans l’abonnement");
    expect(agentProfileBilling({})).toBe("api");
  });
});

describe("subscription profiles and admission", () => {
  let f: AgentsFixture;
  beforeEach(async () => {
    f = await agentsFixture();
  });
  afterEach(async () => {
    await f.store.close();
  });

  it("refuses a subscription for Anthropic and every API-only provider", async () => {
    for (const provider of ["anthropic", "gemini", "mistral", "openrouter"] as const)
      await expect(
        f.create({ provider, billing: "subscription", model: "fixture-model" }),
      ).rejects.toMatchObject({ code: "AGENT_BILLING_UNSUPPORTED", status: 422 });
  });

  it("accepts an allowlisted OpenAI subscription model without any price", async () => {
    await expect(
      f.create({ billing: "subscription", model: "gpt-unlisted" }),
    ).rejects.toMatchObject({ code: "AGENT_SUBSCRIPTION_MODEL_UNSUPPORTED", status: 422 });
    const profile = await f.create({ billing: "subscription", model: SUBSCRIPTION_MODEL });
    expect(profile).toMatchObject({ provider: "openai", billing: "subscription" });
    const api = await f.create({ role: "security" });
    expect(api).not.toHaveProperty("billing");
    const overview = await f.infrastructure.agents.overview(f.freshOwner());
    expect(overview.subscriptionModels).toContainEqual({
      provider: "openai",
      model: SUBSCRIPTION_MODEL,
    });
    expect(overview.catalog.map((o) => o.model)).toEqual(["gpt-6-luna"]);
  });

  it("admits with no frozen price, reserves no money and records free attempts", async () => {
    const profile = await f.create({ billing: "subscription", model: SUBSCRIPTION_MODEL });
    f.provider.submitScript = async (request, context) => {
      await context?.attempts?.intent({
        sequence: 1,
        requestHash: "a".repeat(64),
        provider: "openai",
        model: SUBSCRIPTION_MODEL,
        parentSequence: null,
        relation: "initial",
      });
      await context?.attempts?.outcome({
        sequence: 1,
        requestHash: "a".repeat(64),
        state: "succeeded",
        categories: { input: 30, output: 18, cacheRead: 10, cacheWrite: 0, reasoning: 12 },
        providerRequestId: null,
        streamed: true,
        providerReportedMicros: null,
      });
      return { state: "running", providerRunId: `provider-${request.taskId}`, stopped: false };
    };
    const task = await f.launch(profile.id, profile.revision);
    expect(task.billing).toBe("subscription");
    const [row] = await f.store.db
      .select()
      .from(schema.agentTasks)
      .where(eq(schema.agentTasks.id, task.id));
    expect(row).toMatchObject({ billing: "subscription", price: null });
    const [plan] = await f.store.db
      .select()
      .from(schema.executionPlans)
      .where(eq(schema.executionPlans.adapterId, "local.hermes"));
    expect(plan).toMatchObject({ maxCostMicros: 0, destinations: ["api.openai.com"] });
    expect(plan?.command).toMatchObject({ kind: "agent.run", billing: "subscription" });
    const [budget] = await f.store.db
      .select()
      .from(schema.budgetAccounts)
      .where(eq(schema.budgetAccounts.projectId, f.project.id));
    expect(budget?.reservedMicros).toBe(0);
    await f.work();
    const [request] = f.provider.submissions;
    expect(request?.price).toBeUndefined();
    expect(request?.profile).toMatchObject({ provider: "openai", billing: "subscription" });
    const [attempt] = await f.store.db.select().from(schema.usageAttempts);
    expect(attempt?.metadata).toMatchObject({
      billing: "subscription",
      priceId: null,
      estimatedMicros: 0,
      completeness: "complete",
    });
  });

  it("keeps API billing pricing, reservation and plan shape unchanged", async () => {
    const profile = await f.create();
    await f.launch(profile.id, profile.revision);
    const [plan] = await f.store.db
      .select()
      .from(schema.executionPlans)
      .where(eq(schema.executionPlans.adapterId, "local.hermes"));
    expect(plan?.maxCostMicros).toBe(10000);
    expect(plan?.command).not.toHaveProperty("billing");
    await f.work();
    expect(f.provider.submissions[0]?.price).toBeDefined();
  });

  it("records a dead subscription credential as a typed task failure", async () => {
    const profile = await f.create({ billing: "subscription", model: SUBSCRIPTION_MODEL });
    f.provider.submitScript = async () => ({
      state: "failed",
      providerRunId: null,
      stopped: true,
      reason: "AGENT_SUBSCRIPTION_SIGNIN_REQUIRED",
    });
    const task = await f.launch(profile.id, profile.revision);
    await f.work();
    const detail = await f.detail(task.id);
    expect(detail.task).toMatchObject({
      state: "failed",
      reason: "AGENT_SUBSCRIPTION_SIGNIN_REQUIRED",
    });
  });
});
