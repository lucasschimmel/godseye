# ADR-028: Conversation-first Hermes (model and scope chosen per conversation)

Status: **accepted**, 2026-12-09 (owner delegated the phase A and B decisions). Implemented in control
API `1.26.0`, migration `0035_conversation_profiles`.
Extends ADR-015, ADR-026 and ADR-027. Does not change ADR-004 (authority) or ADR-023 (kill switch).

## Context

Hermes went live in production on 2026-12-09 with one Anthropic key bound in OpenBao. The owner's
feedback on the console:

1. **The flow is too complex.** Before chatting, the owner had to create a *Hermes profile* pinned to
   one project, one environment and one role, pick a provider/model and limits, and only then open a
   conversation *of that profile*. The owner wants the ChatGPT/Claude flow: *New conversation → pick
   the model → pick what it is about → type*.
2. **The provider list is opaque.** The form only offered providers with a reviewed, unexpired price,
   or OpenAI through the subscription allowlist. With no catalog applied only OpenAI appeared, even
   with an Anthropic key bound, and nothing said why. (Likely cause on production: the reviewed catalog
   of ADR-027 was not applied yet; see *Usage → Catalogue tarifaire revu*.)

What must stay: the frozen reviewed price at admission (ADR-026/027), budget reservation, the kill
switch, turn/request/time/output caps, the subscription allowlist `AGENT_SUBSCRIPTION_MODELS`, keys
bound per `(project, environment, role, provider)` in OpenBao `godseye/bindings/hermes*`, one active
task per profile, and the conversation fence on profile revision/hash.

Two structural facts constrain the design:

- **Foundation is environment-scoped.** Plans, grants, reservations, budgets and audit all carry a
  `projectId` and an `environmentId`.
- **Keys are environment-scoped.** Reusing an environment's key for a wider scope would be a silent
  widening of access.

## Decision

### 1. Conversations resolve a server-owned execution profile

`POST /agents/conversations` accepts `{ scope, role?, provider, billing, model, title }` (the legacy
`{ profileId, expectedRevision, title }` body stays accepted). The server resolves the profile turns
run under:

1. Reuse a current, unpaused profile with the same `(project, environment, role, scope, provider,
   billing, model)`, owner-made or not, so an owner profile's limits, tools and budget keep applying.
2. Otherwise create one with `origin: "conversation"`, default limits (one request, one turn, 1 024
   output tokens, 120 s, 0.01 USD reservation) and **no tool policy**. The same `admissionPrice` check
   runs. Tools stay an explicit owner act on the profile (*Profils* view, fresh step-up).
3. A stale server-owned profile (project or environment revision moved) is re-pinned in place
   (`agent.profile.refreshed`); owner profiles are never rewritten.

Every turn still launches through `launchAgentTask`, so the frozen price, reservation, kill switch,
caps, binding lookup and audit run unchanged. The option list is a convenience; admission re-checks.

The unique constraint becomes `(project, environment, role, scope, provider, billing, model)`;
columns `origin` (`owner | conversation`) and `scope` (`environment | platform`) default to the
previous meaning. Profiles still count against the 64-profile cap (`AGENT_PROFILE_LIMIT`).

**Model switch.** `POST /agents/conversations/:id/model` re-points the conversation to another
profile of the same scope and role between turns (409 while a turn runs), under compare-and-set on
the conversation revision, audited as `agent.conversation.model_changed`. Each past turn keeps its own
task snapshot, model and frozen price, so the transcript needs no divider. Changing scope is not
allowed: open a new conversation. The same endpoint with the current model resumes a conversation
whose server-owned profile was re-pinned.

### 2. Scopes and the permission rule

| Scope picked | Recorded on | Credential that must exist |
|---|---|---|
| One environment | that environment | an environment binding for `(project, env, role, provider)` |
| Whole project | the first environment of the project (production first) that holds an environment binding | same as above, for that environment |
| All projects (*platform*) | the environment named by a **platform-marked** binding | a binding entry with `"scope": "platform"` |

A model and scope are offered, and accepted, only when all hold: owner authority and an active scope
(`activeScope`, recovery environments excluded); a reviewed, unexpired, affordable price or a
subscription-allowlisted model; a credential for that exact scope (`provider.supports`, a boolean;
the API never sees the key); a connected runtime and admission not paused.

**Platform scope rules** (the widest scope gets the strictest rules):

- **Its own key.** Only a binding entry explicitly written with `scope: "platform"`
  (`p19-hermes-binding-write.sh --platform`) serves it; an environment key never serves the platform,
  and a platform key never serves an environment. Subscription plans need their own platform sign-in.
- **Read-only.** No tool policy can be set (`AGENT_PLATFORM_READ_ONLY`, also a database check), no
  tool grant per turn, no exact-plan proposals; the console defaults the grounding to *plateforme*
  (the read-only cross-project summary of ADR-024) and the `godseye-concierge` skill.
- **Mandatory budget.** API billing is refused unless a usage budget covers the anchor project or the
  profile (`AGENT_PLATFORM_BUDGET_REQUIRED`), so the widest scope always has a hard cap.

The anchor environment carries the Foundation plan, reservation and audit; no Foundation change was
needed. The owner chooses the anchor deliberately when writing the platform key, so no project's key or
budget is used without an explicit act.

### 3. API

| Endpoint | Change |
|---|---|
| `GET /agents/conversations/options?role=` (new) | All five providers; reviewed models with rates, expiry and affordability plus the subscription allowlist; every scope (platform, each project, each environment) with the credentials it holds (`provider`, `billing`, anchor, `budgeted`); runtime, pause and profile capacity. No key material. |
| `POST /agents/conversations` | New body above; legacy body accepted. Errors: `AGENT_SCOPE_INACTIVE`, `AGENT_BINDING_MISSING`, `AGENT_MODEL_UNPRICED`, `AGENT_PLATFORM_*`, `AGENT_PROFILE_LIMIT`. |
| `POST /agents/conversations/:id/model` (new) | `{ provider, billing, model, expectedRevision }`, idempotent. |
| `GET /agents/conversations[/:id]` | Items gain `scope`, `provider`, `billing`, `model`, `role`. |
| Turns, streaming, profile endpoints | Unchanged; profile views gain `scope`/`origin` when not default. |

### 4. Console

*Hermès → Conversations* is a classic chat: *Nouvelle conversation* on top of the list, each item
showing its model and scope. The new-conversation panel lists every provider; a provider without a
reviewed price says *appliquez le catalogue (Usage → Catalogue tarifaire revu)*, and every model or
scope that cannot run gives its reason (runtime, pause, price ceiling, missing key for this scope,
platform budget). Role and limits sit under *Avancé*. The conversation is created on the first send,
titled from the first line. The header shows scope and model with *Changer de modèle* and, for a
re-pinned profile, *Reprendre la conversation*. The *Créer un profil* prerequisite is gone; *Profils*
stays the advanced place for limits, tools and budgets.

## Consequences

- The owner chats without creating anything first; a profile is created at most once per scope/model.
- Admission guarantees stay on one code path; the change is in how a conversation finds its profile.
- Unavailable providers and scopes are explained instead of hidden.
- Server-owned profiles count against the 64-profile cap; unused ones need manual deletion for now.
- A platform conversation's spend and audit appear under its anchor project. That is the price of no
  Foundation change, made explicit by requiring a platform-marked key and a budget.
- **Deploy order:** older control APIs parse bindings strictly, so the release must be live before any
  `"scope": "platform"` binding entry is written.
