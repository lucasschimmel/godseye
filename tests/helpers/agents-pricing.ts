import { randomUUID } from "node:crypto";
import type { AgentProviderName, UsagePriceView } from "@godseye/contracts";
import { type Store, schema } from "@godseye/store";

/** Reviewed long-lived price: profiles and admission require one per provider/model (ADR-026). */
export async function seedModelPrice(
  store: Store,
  change: {
    provider?: AgentProviderName;
    model?: string;
    input?: number | null;
    output?: number | null;
    reviewedAt?: string;
    expiresAt?: string;
  } = {},
): Promise<UsagePriceView> {
  const provider = change.provider ?? "openai";
  const model = change.model ?? "gpt-6-luna";
  const revision = `fixture-reviewed-${randomUUID()}`;
  const metadata: UsagePriceView = {
    id: randomUUID(),
    price: {
      provider,
      model,
      currency: "USD",
      revision,
      source: "operator-reviewed-fixture",
      reviewedAt: change.reviewedAt ?? "2020-01-01T00:00:00.000Z",
      expiresAt: change.expiresAt ?? "2999-01-01T00:00:00.000Z",
      ratesMicrosPerMillion: {
        input: change.input === undefined ? 100_000 : change.input,
        output: change.output === undefined ? 500_000 : change.output,
        cacheRead: null,
        cacheWrite: null,
        reasoning: null,
      },
    },
    createdAt: "2020-01-01T00:00:00.000Z",
  };
  await store.db.insert(schema.usagePrices).values({
    id: metadata.id,
    identity: `${provider}:${model}:${revision}`,
    metadata,
  });
  return metadata;
}
