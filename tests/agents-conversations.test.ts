import { randomUUID } from "node:crypto";
import type { OpenAgentConversationInput } from "@godseye/contracts";
import { schema } from "@godseye/store";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentProviderProfile } from "../packages/core/src/agents-provider.js";
import { type AgentsFixture, agentsFixture } from "./helpers/agents-fixture.js";
import { seedModelPrice } from "./helpers/agents-pricing.js";
import { toolsSelection } from "./helpers/agents-tools-fixture.js";

/** Conversation-first Hermes (ADR-028): scope and model are chosen per conversation. */
describe("conversation-first Hermes", () => {
  let f: AgentsFixture;
  beforeEach(async () => {
    f = await agentsFixture();
  });
  afterEach(async () => {
    await f.store.close();
  });
  const chat = () => f.infrastructure.agents;
  /** Keys bound only where the predicate says so; the provider answers with booleans only. */
  const bind = (rule: (profile: AgentProviderProfile) => boolean) => {
    f.provider.admission = rule;
  };
  const developmentOnly = (profile: AgentProviderProfile) =>
    profile.environmentId === f.development.id && profile.scope === undefined;
  const platformOnDevelopment = (profile: AgentProviderProfile) =>
    profile.environmentId === f.development.id && profile.scope === "platform";
  const open = (change: Partial<OpenAgentConversationInput> = {}, key = randomUUID()) =>
    chat().chatCreate(
      f.freshOwner(),
      {
        scope: { kind: "environment", projectId: f.project.id, environmentId: f.development.id },
        provider: "openai",
        billing: "api",
        model: "gpt-6-luna",
        title: "New conversation",
        ...change,
      },
      key,
    );
  const profileOf = async (id: string) => {
    const [row] = await f.store.db
      .select()
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, id));
    return row;
  };
  const projectBudget = () =>
    f.infrastructure.usage.putBudget(
      f.freshOwner(),
      {
        projectId: f.project.id,
        scope: "project",
        scopeId: f.project.id,
        expectedRevision: 0,
        limitMicros: 50000,
        windowSeconds: 3600,
        maxRuns: 10,
        maxConcurrent: 1,
      },
      randomUUID(),
    );
  const send = async (id: string, extra: Record<string, unknown> = {}) => {
    const current = await chat().chatDetail(f.freshOwner(), id);
    return chat().chatSend(
      f.freshOwner(),
      id,
      { input: "What changed today?", expectedRevision: current.conversation.revision, ...extra },
      randomUUID(),
    );
  };

  it("opens a conversation without a prior profile and runs it under a server-owned one", async () => {
    bind(developmentOnly);

    const detail = await open();

    const profile = await profileOf(detail.conversation.profileId);
    expect(profile).toMatchObject({
      origin: "conversation",
      scope: "environment",
      projectId: f.project.id,
      environmentId: f.development.id,
      role: "operations",
      provider: "openai",
      model: "gpt-6-luna",
      toolPolicy: null,
      limits: { maxTurns: 1, maxRequests: 1 },
    });
    expect(detail.conversation).toMatchObject({ provider: "openai", model: "gpt-6-luna" });
  });

  it("reuses the same profile for a second conversation with the same scope and model", async () => {
    bind(developmentOnly);

    const first = await open();
    const second = await open({ title: "Another one" });

    expect(second.conversation.profileId).toBe(first.conversation.profileId);
  });

  it("reuses a matching owner profile, keeping its limits", async () => {
    bind(developmentOnly);
    const owned = await f.create();

    const detail = await open();

    expect(detail.conversation.profileId).toBe(owned.id);
  });

  it("refuses a scope without a bound key instead of borrowing another one", async () => {
    bind(developmentOnly);

    await expect(
      open({
        scope: { kind: "environment", projectId: f.project.id, environmentId: f.production.id },
      }),
    ).rejects.toMatchObject({ code: "AGENT_BINDING_MISSING", status: 409 });
  });

  it("anchors a whole-project conversation to the project's environment that holds a key", async () => {
    bind(developmentOnly);

    const detail = await open({ scope: { kind: "project", projectId: f.project.id } });

    expect(detail.conversation.environmentId).toBe(f.development.id);
  });

  it("refuses a model without a reviewed price", async () => {
    bind(developmentOnly);

    await expect(open({ model: "gpt-unreviewed" })).rejects.toMatchObject({
      code: "AGENT_MODEL_UNPRICED",
    });
  });

  it("never serves the platform scope from an environment key", async () => {
    bind(developmentOnly);

    await expect(open({ scope: { kind: "platform" } })).rejects.toMatchObject({
      code: "AGENT_BINDING_MISSING",
    });
  });

  it("creates a read-only concierge profile on the platform key's anchor", async () => {
    bind(platformOnDevelopment);

    const detail = await open({ scope: { kind: "platform" } });

    expect(await profileOf(detail.conversation.profileId)).toMatchObject({
      scope: "platform",
      origin: "conversation",
      environmentId: f.development.id,
      toolPolicy: null,
      skill: { id: "godseye-concierge" },
    });
    expect(detail.conversation.scope).toBe("platform");
  });

  it("refuses a platform turn on API billing until a budget caps the anchor project", async () => {
    bind(platformOnDevelopment);
    const { conversation } = await open({ scope: { kind: "platform" } });

    await expect(send(conversation.id)).rejects.toMatchObject({
      code: "AGENT_PLATFORM_BUDGET_REQUIRED",
    });
  });

  it("admits a platform turn once the anchor project has a budget", async () => {
    bind(platformOnDevelopment);
    const { conversation } = await open({ scope: { kind: "platform" } });
    await projectBudget();

    const detail = await send(conversation.id);

    expect(detail.turns).toHaveLength(1);
    expect(detail.turns[0]?.task.runId).toBeTruthy();
  });

  it("refuses tools on a platform conversation", async () => {
    bind(platformOnDevelopment);
    const { conversation } = await open({ scope: { kind: "platform" } });
    await projectBudget();

    await expect(
      send(conversation.id, {
        toolGrant: toolsSelection(),
      }),
    ).rejects.toMatchObject({ code: "AGENT_PLATFORM_READ_ONLY" });
  });

  it("switches the model between turns within the same scope", async () => {
    bind(developmentOnly);
    await seedModelPrice(f.store, { provider: "anthropic", model: "claude-haiku-5-5" });
    const { conversation } = await open();

    const changed = await chat().chatChangeModel(
      f.freshOwner(),
      conversation.id,
      {
        provider: "anthropic",
        billing: "api",
        model: "claude-haiku-5-5",
        expectedRevision: 0,
      },
      randomUUID(),
    );

    expect(changed.conversation).toMatchObject({
      provider: "anthropic",
      model: "claude-haiku-5-5",
      environmentId: f.development.id,
    });
    expect(changed.conversation.profileId).not.toBe(conversation.profileId);
  });

  it("refuses a model switch while the conversation's profile is answering", async () => {
    bind(developmentOnly);
    await seedModelPrice(f.store, { provider: "anthropic", model: "claude-haiku-5-5" });
    const { conversation } = await open();
    await send(conversation.id);

    await expect(
      chat().chatChangeModel(
        f.freshOwner(),
        conversation.id,
        { provider: "anthropic", billing: "api", model: "claude-haiku-5-5", expectedRevision: 1 },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("re-pins a stale server-owned profile when the conversation is resumed", async () => {
    bind(developmentOnly);
    const { conversation } = await open();
    await f.store.db
      .update(schema.projects)
      .set({ revision: f.project.revision + 1 })
      .where(eq(schema.projects.id, f.project.id));
    await expect(send(conversation.id)).rejects.toMatchObject({ code: "AGENT_PROFILE_STALE" });

    const resumed = await chat().chatChangeModel(
      f.freshOwner(),
      conversation.id,
      { provider: "openai", billing: "api", model: "gpt-6-luna", expectedRevision: 0 },
      randomUUID(),
    );

    expect(resumed.conversation.profileRevision).toBe(1);
    expect((await send(conversation.id)).turns).toHaveLength(1);
  });

  it("explains availability: every provider, keys per scope and the platform budget", async () => {
    bind((profile) => developmentOnly(profile) || platformOnDevelopment(profile));

    const options = await chat().chatOptions(f.freshOwner());

    expect(options.providers).toEqual(["openai", "anthropic", "gemini", "mistral", "openrouter"]);
    expect(options.models).toContainEqual(
      expect.objectContaining({ provider: "openai", model: "gpt-6-luna", billing: "api" }),
    );
    const platform = options.scopes.find((s) => s.scope.kind === "platform");
    expect(platform?.credentials).toContainEqual({
      provider: "openai",
      billing: "api",
      projectId: f.project.id,
      environmentId: f.development.id,
      budgeted: false,
    });
    const production = options.scopes.find(
      (s) => s.scope.kind === "environment" && s.scope.environmentId === f.production.id,
    );
    expect(production?.credentials).toEqual([]);
  });

  it("refuses conversation options to a service actor", async () => {
    const service = { id: "agent", kind: "service" as const, projectIds: [f.project.id] };

    await expect(chat().chatOptions(service)).rejects.toMatchObject({ status: 403 });
  });
});
