import type { AgentConversationOptionsView, ProjectDTO } from "@godseye/contracts";
import { describe, expect, it } from "vitest";
import {
  conversationScopeLabel,
  defaultChoice,
  modelGroups,
  PRICE_CATALOG_HINT,
  scopeChoices,
  titleFrom,
  unavailableReason,
} from "../apps/console/src/lib/hermes-conversations";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const DEV = "22222222-2222-4222-8222-222222222222";
const PROD = "33333333-3333-4333-8333-333333333333";
const projects = [
  {
    id: PROJECT,
    name: "Boutique",
    environments: [
      { id: DEV, name: "development" },
      { id: PROD, name: "production" },
    ],
  },
] as unknown as ProjectDTO[];
const luna = {
  provider: "openai",
  billing: "api",
  model: "gpt-6-luna",
  inputMicrosPerMillion: 100_000,
  outputMicrosPerMillion: 500_000,
  expiresAt: "2999-01-01T00:00:00.000Z",
  affordable: true,
} as const;
const subscription = {
  provider: "openai",
  billing: "subscription",
  model: "gpt-6.2-sol",
  affordable: true,
} as const;
function options(change: Partial<AgentConversationOptionsView> = {}): AgentConversationOptionsView {
  return {
    role: "operations",
    runtime: "available",
    paused: false,
    providers: ["openai", "anthropic", "gemini", "mistral", "openrouter"],
    models: [luna, subscription],
    scopes: [
      {
        scope: { kind: "platform" },
        credentials: [
          {
            provider: "openai",
            billing: "api",
            projectId: PROJECT,
            environmentId: DEV,
            budgeted: false,
          },
        ],
      },
      {
        scope: { kind: "project", projectId: PROJECT },
        credentials: [
          {
            provider: "openai",
            billing: "api",
            projectId: PROJECT,
            environmentId: DEV,
            budgeted: true,
          },
        ],
      },
      {
        scope: { kind: "environment", projectId: PROJECT, environmentId: DEV },
        credentials: [
          {
            provider: "openai",
            billing: "api",
            projectId: PROJECT,
            environmentId: DEV,
            budgeted: true,
          },
        ],
      },
      {
        scope: { kind: "environment", projectId: PROJECT, environmentId: PROD },
        credentials: [],
      },
    ],
    profiles: { used: 1, max: 64 },
    ...change,
  };
}

describe("new conversation availability", () => {
  it("lists every provider and explains one without a reviewed price", () => {
    const groups = modelGroups(options());

    expect(groups.map((g) => g.provider)).toEqual([
      "openai",
      "anthropic",
      "gemini",
      "mistral",
      "openrouter",
    ]);
    expect(groups.find((g) => g.provider === "anthropic")?.empty).toBe(PRICE_CATALOG_HINT);
  });

  it("marks a model usable only when some scope holds its key", () => {
    const openai = modelGroups(options()).find((g) => g.provider === "openai");

    expect(openai?.models.map((m) => [m.option.billing, m.usable])).toEqual([
      ["api", true],
      ["subscription", false],
    ]);
  });

  it("explains a scope without a key for the chosen model", () => {
    const production = scopeChoices(options(), projects, luna).find(
      (choice) => choice.key === `environment|${PROJECT}|${PROD}`,
    );

    expect(production?.reason).toBe("aucune clé API OpenAI liée à ce périmètre");
  });

  it("requires a budget on the anchor project for a platform conversation", () => {
    const platform = scopeChoices(options(), projects, luna).find((c) => c.key === "platform");

    expect(platform).toMatchObject({
      reason: "budget requis sur le projet d’ancrage",
      anchor: "via Boutique · development",
    });
  });

  it("puts the runtime and the kill switch before any other reason", () => {
    const scope = options().scopes[2];
    if (!scope) throw new Error("fixture scope missing");

    expect([
      unavailableReason({ runtime: "unconfigured", paused: true }, luna, scope),
      unavailableReason({ runtime: "available", paused: true }, luna, scope),
    ]).toEqual(["runtime Hermes non connecté", "admission en pause (interrupteur général)"]);
  });

  it("starts from the first model and scope that can run together", () => {
    expect(defaultChoice(options())).toEqual({
      model: "openai|api|gpt-6-luna",
      scope: `project|${PROJECT}`,
    });
  });

  it("titles a conversation from the first line of its first message", () => {
    expect([
      titleFrom("  Pourquoi le build échoue ?\nDétails…"),
      titleFrom("x".repeat(200)),
    ]).toEqual(["Pourquoi le build échoue ?", `${"x".repeat(117)}…`]);
  });

  it("labels a platform conversation as covering every project", () => {
    expect(
      conversationScopeLabel(
        { scope: "platform", projectId: PROJECT, environmentId: DEV },
        projects,
      ),
    ).toBe("Tous les projets");
  });
});
