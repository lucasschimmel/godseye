# ADR-024: Deterministic Hermes grounding and first-party skills

Status: accepted for implementation, 2026-12-06. Partially amends ADR-013 (skill catalog).

## Context

The owner wants to ask Hermes, from a phone, whether a project is affected by a CVE or what the
watches found. Hermes runs model-only (ADR-014/015) with no tools beyond the gVisor data helpers
(ADR-016), and the catalog admits a single bootstrap skill. Giving the model a live tool loop over
platform data would widen its authority and its prompt-injection surface.

## Decision

- **Grounding packs**: a chat turn may request `grounding: "security" | "platform"`. Before
  admission the platform builds a deterministic, read-only context pack (dossiers, findings,
  bulletins, projects, watches) and appends it to the turn input as a delimited block labelled
  untrusted data. The grounded input is what is frozen and hashed, so idempotency and replay stay
  exact. The default `none` leaves existing turns byte-identical.
- **Skills**: the reviewed catalog gains `godseye-security`, `godseye-concierge` and
  `godseye-research` (version 1.0.0, first-party, digest-pinned). They instruct the model to answer
  from provided data, cite identifiers, label opinions and never claim actions.

Hermes native MCP, delegation, memory and learning remain disabled. A live tool loop over the
knowledge plane is deferred until a broker-mediated, scope-enforced tool surface is qualified.

## Consequences

Answers are grounded and auditable without new execution authority. Context is bounded by the
existing per-turn input limit, so large portfolios are summarized deterministically (priority
first). The owner chooses the grounding per turn.
