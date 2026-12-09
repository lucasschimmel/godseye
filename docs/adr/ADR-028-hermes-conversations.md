# ADR-028: Conversation-first Hermes (model and scope chosen per conversation)

Status: **proposed**, 2026-12-09. Awaiting owner approval; nothing below is implemented yet.
Extends ADR-015, ADR-026 and ADR-027. Does not change ADR-004 (authority) or ADR-023 (kill switch).

## Context

Hermes went live in production on 2026-12-09 with one Anthropic key bound in OpenBao. The owner's
feedback on the console:

1. **The flow is too complex.** Before chatting, the owner must create a *Hermes profile*
   (`agents-profile-form.tsx`) pinned to exactly one project, one environment and one role, pick a
   provider/model and limits, and only then open a conversation *of that profile*. The owner wants the
   ChatGPT/Claude flow: *New conversation → pick the model → pick what it is about → type*.
2. **The provider list is opaque.** The form only offers providers with a reviewed, unexpired price,
   or OpenAI through the subscription allowlist (`agentFormProviders`). With no catalog applied, only
   OpenAI appears (subscription allowlist), even though an Anthropic key is bound, and nothing says why.
   (Likely cause on production: the reviewed catalog of ADR-027 was not applied yet. To verify in
   *Usage → Catalogue tarifaire revu*.)

What exists and must stay:

| Property | Where it lives today |
|---|---|
| Frozen reviewed price at admission, refusal when unpriced (`AGENT_MODEL_UNPRICED`) | `agents-billing.ts#admissionPrice`, task `price` column (ADR-026/027) |
| Budget reservation and refusal (`reserveUsage`), per project, per profile, per runner | `usage-budgets.ts`; every Foundation plan carries `projectId` + `environmentId` |
| Kill switch, turn/request/time/output caps, one model attempt per turn | `AgentLimits`, Foundation admission, broker (ADR-014/015/023) |
| Subscription allowlist, OpenAI-only subscription | `AGENT_SUBSCRIPTION_MODELS`, `assertBillingSupported` (ADR-027) |
| Keys per `(project, environment, role, provider)` in OpenBao `godseye/bindings/hermes*` | `hermes-provider.ts#bindingFor` |
| One active task per profile; conversation fenced on profile revision/hash | `assertNotBusy`, `agent_conversations.profile_hash` |
| Read-only cross-project summary ("platform" grounding) already available in any conversation | `agents-grounding.ts#platformPack` (ADR-024) |

Two structural facts drive the design:

- **Foundation is environment-scoped.** `execution_plans.project_id` and `environment_id` are
  `NOT NULL`; grants, reservations, budgets (`usage_budgets.project_id`) and audit all hang off them.
  A conversation with no environment, or with no project, has no Foundation anchor today.
- **Keys are environment-scoped.** There is no key a "whole project" or "all projects" conversation
  could legitimately use. Reusing an environment's key for a wider scope would be a silent widening.

## Decision

### 1. Conversation model

A conversation is the unit the owner manipulates. It records, at creation:

| Field | Meaning |
|---|---|
| `scope` | `{ kind: "environment", projectId, environmentId }` (phase A); later `{ kind: "project", projectId }` and `{ kind: "platform" }` (phase B, section 3) |
| `role` | Default `operations`; selectable under *Avancé* only. Keys are bound per role, so it stays part of the scope |
| `provider`, `billing`, `model` | Chosen in the *New conversation* dialog, validated exactly like a profile today |
| `profileId`, `profileRevision`, `profileHash` | The **execution profile** the turns run under (below). Unchanged columns |

**Profiles become execution profiles, managed by the server.** Instead of the owner creating a profile
first, `POST /agents/conversations` resolves one:

1. Look for a profile with the same `(projectId, environmentId, role, provider, billing, model)`. If one
   exists, is current (`currentProfile`) and not paused, reuse it.
2. Otherwise create one with `origin: "conversation"`, **default limits** (`AGENT_DEFAULTS`:
   1 request, 1 turn, 1024 output tokens, 120 s, $0.01 reservation) and **no tool policy**. The same
   `admissionPrice` check runs (price reviewed, unexpired, affordable; or subscription allowlisted).
3. Never copy a tool policy from another profile. Tools stay an explicit owner act with a fresh
   step-up (unchanged rule of `createAgentProfile`): the owner enables them on the execution profile
   from *Agents* (the former *Profils* view, section 5).

Schema: the unique constraint `agent_profile_scope_role (project_id, environment_id, role)` becomes
`(project_id, environment_id, role, provider, billing, model)`; a new `origin` column
(`owner | conversation`, default `owner`). `AGENT_DEFAULTS.maxProfiles` (64) keeps counting every
profile; reaching it refuses the conversation with `AGENT_PROFILE_LIMIT` and the UI says to delete
unused ones. Every existing guarantee runs unchanged because turns still launch through
`launchAgentTask(profileId, expectedRevision)`: price frozen at admission, budget reservation (project
and profile budgets both match), kill switch, caps, binding lookup, audit.

**Changing model mid-conversation** is allowed between turns (no active turn): the conversation is
re-pointed to another execution profile of the **same scope and role** under compare-and-set on the
conversation revision, audited as `agent.conversation.model_changed`, and shown as a divider in the
transcript. History is plain text and stays within the existing history caps; each past turn keeps its
own task snapshot, model and frozen price. Changing **scope** is not allowed: open a new conversation.

**Concurrency.** One active task per execution profile stays the rule, so two conversations on the same
scope + model answer one after the other. The composer shows *Hermes répond dans une autre
conversation de ce périmètre* instead of an error. This is accepted for a single-owner platform.

### 2. Scope and permission rule (phase A: environment scope only)

The server offers, and accepts, a `(scope, role, provider, billing, model)` only when **all** hold:

1. **Owner authority** (`assertOwner`) and an **active scope**: project exists, not suspended, not
   in staged deletion; environment ordinary, not expired/quarantined (`activeScope`).
2. **Price or allowlist**: API billing needs a reviewed, unexpired, affordable price; subscription
   needs `AGENT_SUBSCRIPTION_MODELS` and the provider's allowed billing modes.
3. **Credential for that exact scope**: a binding for `(project, environment, role, provider)` in
   `bindings/hermes*`, or for subscription a signed-in plan credential for that scope
   (`provider.supports(profile)`; the API only learns a boolean, never the key).
4. **Runtime** connected and admission not paused by the kill switch.

Admission re-checks all four on every turn; the option list is a convenience, not an authority.

### 3. "All projects" and "whole project" (phase B, needs owner decision)

No existing binding can serve these scopes, and Foundation cannot anchor them, so they are **not
offered in phase A**: the scope picker shows them disabled with the reason *Nécessite une clé
plateforme (voir ADR-028 §3)*. Meanwhile, the existing *Contexte plateforme* grounding already lets an
environment-scoped conversation answer cross-project questions from a read-only summary.

Proposed rule for phase B (recommended option):

- **Platform scope = read-only concierge.** Role `concierge` (new), **no tools** until the M3 MCP
  tools exist and enforce per-project scope server-side; grounding defaults to *platform*; exact-plan
  proposals are disabled (they only reference same-scope plans).
- **Its own key.** A binding entry `{ scope: "platform", role: "concierge", apiKey }` per provider,
  written explicitly with `p19-hermes-binding-write.sh --platform --provider …`. Never derived from, nor
  falling back to, a project binding. No platform key → platform scope unavailable.
- **Its own budget.** Foundation plans gain a scope `platform` (nullable `project_id`/`environment_id`
  only for `agent.run` with `scope = platform`); `usage_budgets` gains scope `platform`. API billing
  on platform scope is **refused unless a platform monthly budget exists** (stricter than project scope,
  where a budget is optional), so the widest scope always has a hard cap.
- **Whole project (no environment)** follows the same pattern one level down: role-bound project
  key `{ projectId, environmentId: "*", role }` written with `--environment all`, plans with scope
  `project`, project budget required, read-only. Environment bindings never serve it.

Alternative (cheaper, not recommended): anchor platform conversations to one owner-designated
environment and its key. It needs no Foundation change, but it uses a project's key and budget for
cross-project work, which is exactly the silent widening to avoid.

### 4. API changes (phase A)

| Endpoint | Change |
|---|---|
| `GET /agents/conversations/options` (new) | Scopes the caller may use, each with providers → models → billing, and for every unavailable combination a **reason code**: `AGENT_MODEL_UNPRICED`, `AGENT_PRICE_EXPIRED`, `AGENT_BINDING_MISSING`, `AGENT_SUBSCRIPTION_SIGNIN_REQUIRED`, `AGENT_BILLING_UNSUPPORTED`, `AGENT_MODEL_UNAFFORDABLE`, `AGENT_RUNTIME_UNAVAILABLE`, `AGENT_ADMISSION_PAUSED`, `AGENT_SCOPE_INACTIVE`, `AGENT_SCOPE_NOT_SUPPORTED` (phase B scopes). Lists **all five providers**, never only the available ones. No key material. |
| `POST /agents/conversations` | Body becomes `{ scope, role?, provider, billing, model, title? }` (step-up as today when it creates an execution profile). The legacy `{ profileId, expectedRevision, title }` body stays accepted. Idempotency key unchanged. Title defaults to the first message, trimmed to 120 chars. |
| `POST /agents/conversations/:id/model` (new) | `{ provider, billing, model, expectedRevision }`; section 1 rules; 409 while a turn is active. |
| `GET /agents/conversations` | Each item gains `scope`, `provider`, `billing`, `model` for the sidebar. |
| `POST /agents/conversations/:id/turns`, streaming transport | Unchanged. |
| Profile endpoints | Unchanged; views gain `origin`. |

Contracts in `packages/contracts/src/agents-chat.ts`; core in `agents-chat.ts` (resolution helper in a
new `agents-conversation-scope.ts` to stay under the 400-line gate); migration `0035_conversation_profiles`.

### 5. UI (console, French labels)

**Hermès → Conversations** becomes a classic chat:

- **Left column**: *Nouvelle conversation* button on top, then conversations grouped by day, each
  with its title and a small chip `Projet · Env` and the model.
- **New conversation** (inline panel, not a modal, keyboard-first):
  1. *Modèle*: one list grouped by provider. Available models are selectable; others are shown greyed
     with their reason in plain French, e.g.
     - *Anthropic — aucun tarif revu. Appliquez le catalogue (Usage → Catalogue tarifaire revu).*
     - *Mistral — aucune clé liée pour Projet X · production.*
     - *OpenAI · abonnement ChatGPT — reconnectez-vous.*
     Each model shows its billing chip (*Clé API · 0,30 $/M entrée* or *Abonnement ChatGPT*) and the
     OpenRouter and subscription caveats already in `agents-labels.ts`.
  2. *Périmètre*: *Tous les projets* (disabled in phase A, with its reason), then each project with its
     environments; only environments with a usable credential for the chosen model are enabled, the
     others show why. If the scope has exactly one usable environment it is pre-selected.
  3. *Avancé* (collapsed): role, and a read-only line with the limits that will apply.
  4. Composer is right there; the conversation is created on the first send, not before.
- **Conversation header**: title, scope chip (not editable), model chip with *Changer de modèle*
  (disabled while Hermes answers), budget remaining for the scope.
- **Composer**: unchanged grounding selector and tools toggle; tools only appear when the execution
  profile has a tool policy.

**Profils → Agents** (later rename, same view): lists execution profiles with origin, spend, pause,
tools and limits. It becomes the advanced place to tune limits and enable tools, not a prerequisite.

### 6. Migration from existing profiles

- No data loss, no rewrite: existing profiles keep `origin: "owner"` and stay usable; existing
  conversations keep their `profileId` and fence unchanged.
- New conversations reuse an owner profile when its `(scope, role, provider, billing, model)` matches,
  so its limits, tool policy and per-profile budget keep applying.
- The constraint change only widens uniqueness, so every existing row stays valid. The migration
  backfills `origin = 'owner'`.
- Watches keep referencing profiles by id; nothing changes for them.
- The *Créer un profil* call-to-action on the empty conversation view is replaced by the *New
  conversation* panel.

## Consequences

- The owner chats without creating anything first; a profile is created at most once per scope/model.
- Every admission guarantee stays on the same code path (`launchAgentTask`); the change is in how a
  conversation finds its profile, not in what admission checks.
- Unavailable providers are explained instead of hidden.
- Implicit profiles count against the 64-profile cap; unused ones need manual deletion (an automatic
  cleanup is a later change).
- "All projects" waits for phase B and an explicit owner decision on §3. Its cost is a Foundation scope
  extension (plans, budgets, audit) plus a new binding kind and renderer policy path.

## Open questions for the owner

1. Approve phase A as written (environment scope, implicit execution profiles, model switch)?
2. Phase B: platform scope with its own key and a **mandatory** platform budget (recommended), or the
   anchored alternative?
3. Should "whole project" exist at all, or is *one environment* + *platform* enough?
