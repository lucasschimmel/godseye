import { z } from "zod";
import { AGENT_BILLING_MODES, AGENT_PROVIDERS, BoundedLabel, ModelLabel } from "./agents.js";
import { UsagePage } from "./usage-query.js";

const Id = z.string().uuid();
const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Label = BoundedLabel;
export const USAGE_CATEGORIES = [
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "reasoning",
] as const;
/** Exclusive billable categories: input excludes cache, output excludes reasoning. Unknown categories remain null. */
export const UsageCategories = z
  .object({
    input: Count.nullable(),
    output: Count.nullable(),
    cacheRead: Count.nullable(),
    cacheWrite: Count.nullable(),
    reasoning: Count.nullable(),
  })
  .strict();
export type UsageCategoriesView = z.infer<typeof UsageCategories>;
export const AttemptIntent = z
  .object({
    sequence: z.number().int().min(1).max(64),
    requestHash: z.string().regex(/^[a-f0-9]{64}$/),
    provider: z.enum(AGENT_PROVIDERS),
    model: ModelLabel,
    parentSequence: z.number().int().min(1).max(64).nullable(),
    relation: z.enum(["initial", "continuation", "retry", "fallback"]),
  })
  .strict();
export type AttemptIntentInput = z.infer<typeof AttemptIntent>;
export const AttemptOutcome = z
  .object({
    cacheWriteTtl: z.enum(["5m", "1h", "mixed", "unknown", "not-applicable"]).optional(),
    reportedTotals: z
      .object({ input: Count.nullable(), output: Count.nullable() })
      .strict()
      .optional(),
    sequence: z.number().int().min(1).max(64),
    requestHash: z.string().regex(/^[a-f0-9]{64}$/),
    state: z.enum(["succeeded", "failed", "unknown"]),
    categories: UsageCategories,
    providerRequestId: Label.nullable(),
    streamed: z.boolean(),
    providerReportedMicros: Count.nullable(),
  })
  .strict();
export type AttemptOutcomeInput = z.infer<typeof AttemptOutcome>;
export interface UsageAttemptReporter {
  intent(input: AttemptIntentInput): Promise<void>;
  outcome(input: AttemptOutcomeInput): Promise<void>;
}
export const UsageAttempt = AttemptIntent.extend({
  id: Id,
  runId: Id,
  projectId: Id,
  environmentId: Id,
  taskId: Id.nullable(),
  profileId: Id.nullable(),
  runner: z.enum(["codex", "claude-code"]).nullable(),
  skillId: Label.nullable(),
  intentAt: z.string().datetime(),
  outcome: AttemptOutcome.nullable(),
  outcomeAt: z.string().datetime().nullable(),
  estimatedMicros: Count.nullable(),
  priceId: Id.nullable(),
  /**
   * Absent means "api". A subscription attempt has no price; its marginal cost is included in
   * the owner's plan, so its estimate is 0 once the outcome is known.
   */
  billing: z.enum(AGENT_BILLING_MODES).optional(),
  evidence: z.literal("trusted-broker"),
  completeness: z.enum(["pending", "complete", "partial", "unknown"]),
}).strict();
export type UsageAttemptView = z.infer<typeof UsageAttempt>;
/** Largest prompt a long-context threshold may name (tokens). */
export const USAGE_MAX_CONTEXT_TOKENS = 10_000_000;
/**
 * Higher rates billed for the whole request once its prompt (input, cache reads and cache writes)
 * exceeds `aboveInputTokens` tokens, e.g. OpenAI over 272k or Claude Haiku 5.5 over 100k.
 */
export const UsageLongContextTier = z
  .object({
    aboveInputTokens: z.number().int().min(1).max(USAGE_MAX_CONTEXT_TOKENS),
    ratesMicrosPerMillion: UsageCategories,
  })
  .strict();
export type UsageLongContextTierView = z.infer<typeof UsageLongContextTier>;
export const PutUsagePrice = z
  .object({
    cacheWriteTtl: z.enum(["5m", "1h"]).optional(),
    longContext: UsageLongContextTier.optional(),
    provider: z.enum(AGENT_PROVIDERS),
    model: ModelLabel,
    currency: z.literal("USD"),
    revision: Label,
    source: z.string().min(1).max(512),
    reviewedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    ratesMicrosPerMillion: UsageCategories,
  })
  .strict()
  .refine(
    (v) => Date.parse(v.expiresAt) > Date.parse(v.reviewedAt),
    "Price expiry must follow review",
  )
  .refine(
    (v) =>
      !v.longContext ||
      USAGE_CATEGORIES.every((category) => {
        const base = v.ratesMicrosPerMillion[category],
          long = v.longContext?.ratesMicrosPerMillion[category] ?? null;
        return base === null || long === null || long >= base;
      }),
    "Long-context rates cannot be below the standard rates",
  );
export type PutUsagePriceInput = z.infer<typeof PutUsagePrice>;
export const UsagePrice = z
  .object({ id: Id, price: PutUsagePrice, createdAt: z.string().datetime() })
  .strict();
export type UsagePriceView = z.infer<typeof UsagePrice>;
/** Applies the reviewed price catalog shipped with this release (usage-price-catalog.ts). */
export const ApplyUsagePriceCatalog = z.object({ revision: Label }).strict();
export type ApplyUsagePriceCatalogInput = z.infer<typeof ApplyUsagePriceCatalog>;
export const UsagePriceCatalogResult = z
  .object({ revision: Label, prices: z.array(UsagePrice).max(500) })
  .strict();
export type UsagePriceCatalogResultView = z.infer<typeof UsagePriceCatalogResult>;
export const PutUsageBudget = z
  .object({
    projectId: Id,
    scope: z.enum(["project", "profile", "runner"]),
    scopeId: z.string().min(1).max(128),
    expectedRevision: Count,
    limitMicros: Count,
    windowSeconds: z.number().int().min(60).max(2678400),
    maxRuns: z.number().int().min(1).max(10000),
    maxConcurrent: z.number().int().min(1).max(1000),
  })
  .strict();
export type PutUsageBudgetInput = z.infer<typeof PutUsageBudget>;
export const UsageBudget = PutUsageBudget.omit({ expectedRevision: true })
  .extend({
    id: Id,
    revision: Count,
    reservedMicros: Count,
    spentMicros: Count,
    activeRuns: Count,
    windowRuns: Count,
    pressure: z.enum(["available", "exhausted", "overcommitted"]),
  })
  .strict();
export type UsageBudgetView = z.infer<typeof UsageBudget>;
export const ImportUsageInvoice = z
  .object({
    projectId: Id,
    provider: z.enum(AGENT_PROVIDERS),
    currency: z.literal("USD"),
    invoiceId: Label,
    source: z.enum(["operator-import", "fixture"]),
    periodStart: z.string().datetime(),
    periodEnd: z.string().datetime(),
    lines: z
      .array(z.object({ lineId: Label, attemptId: Id.nullable(), amountMicros: Count }).strict())
      .min(1)
      .max(500),
  })
  .strict();
export type ImportUsageInvoiceInput = z.infer<typeof ImportUsageInvoice>;
export const UsageInvoice = z
  .object({
    id: Id,
    invoice: ImportUsageInvoice,
    importedAt: z.string().datetime(),
    reconciliations: z
      .array(
        z
          .object({
            at: z.string().datetime(),
            matched: Count,
            unmatched: Count,
            discrepancyMicros: z
              .number()
              .int()
              .min(-Number.MAX_SAFE_INTEGER)
              .max(Number.MAX_SAFE_INTEGER)
              .nullable(),
            unknown: Count,
          })
          .strict(),
      )
      .max(100),
  })
  .strict();
export type UsageInvoiceView = z.infer<typeof UsageInvoice>;
export const UsageSummary = z
  .object({
    attemptCount: Count,
    pendingCount: Count,
    unknownCount: Count,
    estimatedMicros: Count.nullable(),
    providerReportedMicros: Count.nullable(),
    invoiceMicros: Count.nullable(),
    conservativeChargedMicros: Count.nullable(),
    reservedMicros: Count.nullable(),
    legacyRunCount: Count,
    completeness: z.enum(["complete", "partial", "unknown"]),
    adminBilling: z.literal("unconfigured"),
  })
  .strict();
export type UsageSummaryView = z.infer<typeof UsageSummary>;
export const UsageOverview = z
  .object({
    summary: UsageSummary,
    page: UsagePage,
    attempts: z.array(UsageAttempt).max(1000),
    budgets: z.array(UsageBudget).max(500),
    prices: z.array(UsagePrice).max(500),
    invoices: z.array(UsageInvoice).max(100),
    truncated: z.boolean(),
  })
  .strict();
export type UsageOverviewView = z.infer<typeof UsageOverview>;
