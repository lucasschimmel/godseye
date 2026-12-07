# ADR-027: Reviewed price catalog, long-context pricing and subscription billing

Status: accepted, 2026-12-07. Extends ADR-026.

## Context

ADR-026 made the usage price table the model catalog, but shipped no prices: the owner had to type
every rate by hand, the default `openai/gpt-6-luna` price had lapsed and the coding broker's
built-in catalog expired on 2026-11-21. The estimate method also had two gaps:

- a price without a rate for a category (for example no cache-write price) made every estimate
  unknown, even when that category's count was zero;
- several providers bill the whole request at higher rates past a prompt-size threshold (OpenAI over
  272k input tokens, Claude Haiku 5.5 over 100k, some OpenRouter routes), which the price table could
  not express. Request bodies of up to 256 KiB can cross such thresholds.

The owner also asked to use subscriptions where providers allow it: Anthropic by API only, OpenAI by
API key or ChatGPT subscription.

## Decision

1. **Reviewed catalog in the release.** `packages/contracts/src/usage-price-catalog.ts` lists the
   list prices read on each provider's official page on the review date (Standard tier, USD, micros
   per million tokens), with the source URL and a 90-day expiry (shorter when a price change is
   announced, e.g. Gemini 3.8 Flash on 2027-01-01). The owner applies it with
   `POST /usage/prices/catalog` (console: *Tarifs revus de cette version*); each entry becomes an
   immutable price revision, re-applying is a no-op and expired entries are skipped. Hand-entered
   prices keep working. Nothing is priced until the owner applies the catalog.
2. **Billing rules encoded in every entry.**
   - Reasoning/thinking tokens are billed at the output rate.
   - Cache reads use the provider's cached-input rate; cache writes are priced only where the broker
     could trigger them (Anthropic 5-minute writes). The brokers never send cache hints.
   - Batch, Flex, Priority/Fast, data-residency and regional uplifts are never requested (the brokers
     force the default service tier) and are not priced.
   - Where public prices disagree (Mistral Large), the higher figure is kept.
3. **Estimate method.** Categories stay exclusive and the sum is rounded up once. A zero count needs
   no rate; a non-zero count without a rate leaves the estimate unknown. A price may carry a
   `longContext` tier `{aboveInputTokens, ratesMicrosPerMillion}`: when the prompt (input + cache
   reads + cache writes) exceeds the threshold, every category uses the tier's rates. An unknown
   prompt size cannot pick a tier, so the estimate stays unknown.
4. **Reservation never under the real tier.** The admitted price carries `longContextAboveTokens`.
   The Hermes broker caps the prompt allowance at `threshold - overhead` (UTF-8 bytes bound tokens),
   so the standard rates it reserves always bound the charge. Admission refuses a threshold that the
   fixed 8192-token overhead already reaches (`AGENT_MODEL_UNAFFORDABLE`).
5. **Billing modes.** Each provider declares the billing modes it allows: OpenAI `api` and
   `subscription`; Anthropic, Gemini, Mistral and OpenRouter `api` only. Anthropic forbids third
   parties from storing or intermediating Claude subscription credentials, so it stays API-only.
6. **OpenAI subscription through "Sign in with ChatGPT".** The only route OpenAI documents for
   non-Codex apps is its plan-usage programme: an OAuth client registered per owner and host, tokens
   scoped `chatgpt.tokens.use.direct`, inference on `api.openai.com/v1/responses` with `store:false`
   and `stream:true`. GODSEYE never uses `chatgpt.com/backend-api`, Codex's client id or Codex
   `auth.json`. The control API keeps the rotating refresh token in a private state file and gives the
   broker only short-lived access tokens; the broker translates Hermes' chat-completions requests to
   the Responses API. Subscription tasks freeze no price and reserve no money: usage counts against
   the ChatGPT plan limits, which OpenAI enforces. Request, turn and time limits still apply.
   Procedure: [hermes-subscriptions.md](../development/hermes-subscriptions.md).

## Consequences

- One click prices 23 models; prices must be re-reviewed before they expire (2027-03-07 at the
  latest), otherwise profiles are refused with `AGENT_MODEL_UNPRICED` as before.
- Estimates no longer turn unknown because of an unused category, and long prompts are priced at the
  rates the provider actually bills.
- Prompts are capped at the long-context threshold of the selected model; larger prompts need a model
  without a tier.
- Gemini's OpenAI-compatible `max_tokens` is not documented to bound thinking tokens; a Gemini attempt
  can therefore cost more than its reservation, which the estimate and budget pressure then show.
- OpenAI has not stated whether a privately self-hosted, single-owner platform is eligible for the
  plan-usage programme; the subscription mode is opt-in and unused until the owner signs in.
  Real subscription traffic is not covered by automated tests.
- The coding runners (Codex, Claude Code) stay on API keys: the sanctioned subscription route for
  the Codex CLI requires its own `auth.json` inside the sandbox, which the runner design forbids.
