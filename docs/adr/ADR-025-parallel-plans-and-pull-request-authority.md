# ADR-025: Parallel plan dispatch, lockfile reads and owner-approved pull requests

Status: accepted for implementation, 2026-12-06. Amends ADR-017 and ADR-018.

## Context

The owner wants coding agents with sub-agents that can fix a vulnerable dependency end to end.
Plans dispatch serially (ADR-018) and coding runners return patches but never push (ADR-017).
The GitHub App token is read-only and its transport cannot read repository files, so private
project lockfiles cannot be inventoried.

## Decision

- **Parallelism**: a plan may declare `parallelism` 1–4. Ready steps (all dependencies succeeded)
  dispatch concurrently up to that width; each child keeps its durable identity, authority
  revalidation and failure blocking. The default `1` keeps the previous behaviour and plan hash.
- **Lockfile reads**: the GitHub transport may read a fixed allowlist of lockfile names at the
  repository root or one level deep, size-capped, files only.
- **Pull requests**: after a successful coding task, the owner may approve — with fresh passkey
  step-up and the exact patch digest — opening a pull request. The platform applies the patch
  strictly (no fuzz, no path escape) to the task's exact source commit, creates a new branch
  `godseye/fix-<task>` (an existing ref is refused) and opens a pull request against the
  configured branch. It never merges, deploys or pushes to existing branches. Intent is persisted
  before effects; unknown outcomes are reconciled read-only.

## Consequences

The App needs `contents: write` and `pull_requests: write`, granted by the owner in GitHub; until
then the action fails with an explicit error. Merging stays a human decision and CI remains the
gate. Wider plans can exhaust budgets faster; aggregate plan ceilings and project budgets still
apply.
