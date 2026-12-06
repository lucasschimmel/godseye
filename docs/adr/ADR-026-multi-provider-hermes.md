# ADR-026: Multi-provider Hermes models

Status: accepted, 2026-12-06. Supersedes the "OpenAI is the selected API" clause of ADR-013.

## Context

Hermes reaches a model only through the trusted egress broker (`scripts/hermes_gateway_broker.py`).
The broker was fixed to `api.openai.com`, the contract allowed a single model (`gpt-6-luna`) and the
per-attempt reservation hardcoded that model's price ($0.10 / $0.50 per million tokens). The owner
wants to choose the provider and model per agent profile: OpenAI, Anthropic, Google Gemini, Mistral
and OpenRouter.

## Decision

1. **Providers.** `AGENT_PROVIDERS = openai | anthropic | gemini | mistral | openrouter`. Each has one
   fixed HTTPS destination and API shape:

   | Provider   | Host                                 | Path                                  | Shape                  |
   |------------|--------------------------------------|---------------------------------------|------------------------|
   | openai     | `api.openai.com`                     | `/v1/chat/completions`                | OpenAI chat            |
   | anthropic  | `api.anthropic.com`                  | `/v1/messages`                        | Anthropic Messages (native) |
   | gemini     | `generativelanguage.googleapis.com`  | `/v1beta/openai/chat/completions`     | OpenAI-compatible      |
   | mistral    | `api.mistral.ai`                     | `/v1/chat/completions`                | OpenAI-compatible      |
   | openrouter | `openrouter.ai`                      | `/api/v1/chat/completions`            | OpenAI-compatible      |

   Hermes keeps speaking OpenAI chat-completions to the local broker. The broker forwards the
   validated body unchanged in meaning: OpenAI-only fields (`service_tier`, `reasoning_effort`,
   `store`) are sent to OpenAI only, and OpenAI-compatible providers get `max_tokens`. For Anthropic
   the broker translates natively to the Messages API (system prompt, text, tool definitions,
   `tool_use`/`tool_result`, streaming events) and translates the reply back into OpenAI
   chat-completion frames; it never uses an OpenAI compatibility shim. Cache hints are never sent.

2. **Catalog = reviewed prices.** There is no hardcoded model list. A `(provider, model)` pair is
   selectable when the usage price table holds a reviewed, unexpired price for it. Profile
   configuration fails with `AGENT_MODEL_UNPRICED` (409) otherwise, and admission re-checks it. The
   default profile stays `openai / gpt-6-luna`; existing profiles without a provider read as `openai`.

3. **Reservation from the price.** The admitted task freezes the price it was admitted under. The
   provider request carries `price: {priceId, inputMicrosPerMillion, outputMicrosPerMillion}` and the
   broker computes its input allowance and per-attempt reservation from those rates instead of the
   former constants. A zero or missing rate refuses the attempt.

4. **Keys.** One OpenBao binding per provider. The existing `godseye/bindings/hermes` document stays
   the OpenAI binding; other providers use `godseye/bindings/hermes-<provider>` with the same
   `[{projectId, environmentId, role, apiKey}]` document. `p19-hermes-binding-write.sh --provider`
   writes them (create-only, hidden prompt). The control API selects the key by
   `(project, environment, role, provider)`; the Hermes child never receives it.

5. **Destinations and evidence.** Grants and plans record the provider host instead of the constant
   `api.openai.com`. Attempt intents and outcomes carry the real provider; usage evidence parses
   OpenAI-shaped usage for the OpenAI-compatible providers and Anthropic usage for Anthropic.
   OpenRouter's reported cost, when present, fills `providerReportedMicros`.

## Consequences

- The owner can pick, per profile, any provider and model for which a key and a reviewed price exist.
- OpenRouter routes to third parties: prompts transit an additional processor and the effective price
  depends on the routed upstream. It is offered, never the default; its price must be reviewed like
  any other.
- Each new provider is one more egress destination and key to rotate; the binding stays per
  project, environment and role.
- Coding runners (Codex, Claude Code) are unchanged.
