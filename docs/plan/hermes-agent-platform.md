# Hermes agent platform — from 25% to 95%

Status: **accepted**, 2026-12-06. The owner delegated the decisions in §13 and asked for M0–M6
(without the 72-hour soak). Implementation decisions are in ADR-022 to ADR-025. Input: the
[2026-12-05 audit](../reviews/2026-12-05-dedicated-server-audit.md) scored "Hermes and coding
agents" at **25%**.

## 1. What "95%" means

The audit's 25% reflects that the software exists locally but nothing runs on the dedicated
server. This proposal widens the target from "Hermes works" to an **owner-controlled agent
platform**: a chat concierge, several recurring watch agents (CVE first), audit agents, coding
agents with sub-agents, all visible and controllable from the console, including on a phone.

Scoring rubric for the next audit. Each line is binary and needs live dedicated-server evidence;
local or fixture evidence scores zero.

| # | Capability (live, PC off) | Weight |
|---|---|---|
| R1 | Hermes runtime active on the server, real model call within budget, owner key from OpenBao | 10 |
| R2 | Concierge chat from a phone: cross-project answers grounded in platform data, with citations | 10 |
| R3 | Inventory: SBOM for every deployed image, every project lockfile at its deployed commit, and the platform and infra components | 10 |
| R4 | Advisory mirror (OSV + KEV + EPSS) refreshed on schedule, matched against inventory deterministically | 10 |
| R5 | CVE findings lifecycle: new / triaged / waived (with expiry) / fixed, delta-only alerts to Discord | 10 |
| R6 | Hermes triage of new high findings: exploitability note and remediation proposal in French | 5 |
| R7 | Watch engine: owner-defined recurring watchers, enable/disable, run now, history, budgets | 10 |
| R8 | At least one custom owner watch (e.g. competitive) producing source-linked deltas | 5 |
| R9 | Coding agent with a real model fixes a dependency finding and opens a PR after owner approval | 10 |
| R10 | Sub-agents: parallel fan-out inside one approved plan, with an aggregate budget | 5 |
| R11 | Audit agent reviews each push to a project (secrets + SAST + LLM review), delta-only | 5 |
| R12 | Kill switch, per-agent monthly budgets and a 72-hour soak without unknown runs left unresolved | 10 |

R1–R12 = 100. The audit can then be read as the sum of passed lines; 90–95% means everything
except at most one 5–10 point line.

## 2. Where we are

Implemented and locally verified (ADR-013 to ADR-019):

- Pinned Hermes `0.23.1` with sealed Python env; three roles (`operations`, `security`,
  `research-marketing`); one bootstrap skill `godseye-context@1.0.0`.
- Agent Center tasks, streaming multi-turn chat, inert artifacts, exact-plan approval inbox.
- Five trusted data tools inside gVisor; Foundation grants, reservations, leases, unknown-run
  reconciliation; usage journal and budgets (API `1.15.0`).
- Codex and Claude Code runners (KVM locally; work-VM profile `disposable-vm-container` on the
  server, still `available:false`). They return patches and never push.
- Owner-approved plans: ≤ 12 steps, **serial** dispatch, Hermes children model-only.
- The control API reaches Hermes through one child process per action
  (`apps/control-api/src/hermes-provider.ts` → `scripts/hermes_gateway.py`, NDJSON over stdio);
  Hermes sees only a broker key and a loopback `OPENAI_BASE_URL`. A binding is a per-scope
  `{projectId, environmentId, role, apiKey}` entry; a profile is runnable only with model
  `gpt-6-luna` and at most 1 request (4 with tools).
- Coding bindings pair Codex with `gpt-5.4-mini` and Claude Code with `claude-haiku-5-5`. The
  broker price catalog expired on 2026-11-21 (`scripts/coding_guest_broker.py:25`): any real
  call needs a fresh price review first.
- The only inbox is per conversation (`agent_chat_proposals`); no skills catalog (F23) and no
  global approval inbox (F34) exist yet.
- Scanning today: `bun audit --audit-level=high` in the platform `Jenkinsfile`; the app build
  template runs `trivy image` but keeps only severity **counts**
  (`infra/jenkins/app-build/build-app.sh`, `--sbom=false`), so a CVE published after the build is
  never matched; `packages/core/src/delivery-scan.ts` gates promotion on that count. Trivy is
  **not installed** on the server yet (`p10-install-trivy.sh` never run). No lockfile parsing,
  SBOM, OSV, syft, semgrep, gitleaks, findings table or baseline diff exists anywhere.
- Scheduling: per-cell application cron (`job_definitions`), and a platform Inngest function that
  runs every minute but only calls `foundation.reconcileExpired()`
  (`apps/jobs-runtime/src/platform.ts`). It is the natural host for the watch engine; the
  `godseye-jobs` unit is not enabled on the server.
- Notifications: webhook and Discord adapters with redaction, but production only sends incidents;
  `NotificationChannelEngine.notify()` is called only by tests, and no channel is configured on
  the server.
- GitHub: the App token requests `contents: read`, but the transport allowlist
  (`packages/core/src/delivery-github.ts:135-141`) has no contents/tree route, so reading a
  project's lockfiles needs a new allowlisted route. Coding runners copy a pre-registered local Git
  source; they do not clone from GitHub.
- OpenBao-rendered binding templates and readiness units exist but were never executed
  (`infra/dedicated-server/templates/`); the renderer currently reuses the control API's AppRole
  instead of a dedicated read-only one.

Deliberately disabled upstream Hermes features (ADR-013): toolsets, MCP, memory, learning,
gateway, cron, delegation. Chat context is capped at four previous exchanges / 16 KiB, and each
conversation is bound to a single project/environment profile.

Missing for the target: server activation, any knowledge source beyond the prompt, a recurring
scheduler for agents, an inventory and advisory store, cross-project chat, parallel sub-agents,
a PR path, and a console layout that works on a phone.

## 3. Principles

1. **The platform is the authority, Hermes is the brain.** Scheduling, grants, budgets, approvals
   and audit stay in Foundation. Hermes never gets its own cron, credentials or approval power.
2. **Scanners detect, models triage.** Matching a version against an advisory is deterministic
   code. The model explains, prioritizes and proposes; it never decides a finding is absent.
3. **Deltas or silence.** A watch run notifies only on change versus its previous snapshot.
4. **Read-only by default.** Watchers run under standing grants for passive work (the spec's
   "approved recurring passive audits" row). Anything that writes — branch, PR, deploy, publish —
   goes through the inbox with a fresh approval.
5. **External text is hostile.** Advisories, web pages, repository files and dependency READMEs
   are untrusted input: quoted as data, never able to widen a grant (prompt-injection boundary).
6. **Everything is visible.** Every run has a row, a status, a cost and evidence; nothing an
   agent does is only in a log.

## 4. Target architecture

```text
                         Owner (desktop / phone over WireGuard)
                                       |
             +-------------------------+--------------------------+
             |  Console: Hermès chat · Agents · Veilles · Sécurité |
             |           Tâches · Inbox · Coûts                    |
             +-------------------------+--------------------------+
                                       | owner API
+--------------------------------------+-----------------------------------------+
| Control API (pro VM)                                                           |
|  Foundation: queue · grants · reservations · leases · audit · usage           |
|  Watch engine: definitions (standing grants) · schedules · runs · deltas      |
|  Orchestrator: plans (parallel DAG) · inbox · kill switch                     |
|  Knowledge plane: inventory/SBOM · advisory mirror · findings · watch notes  |
|        └── exposed to Hermes as a first-party read-only MCP server            |
+----------+---------------------------+-----------------------+-----------------+
           |                           |                       |
   Hermes runtime (pro VM)     Scanners (work VM sandbox)  Coding runners (work VM)
   concierge + specialists     syft · osv-scanner · trivy  Codex · Claude Code
   model egress via broker     gitleaks · semgrep          patch → branch → PR
           |                                                   |
      OpenAI (budgeted)                                 GitHub App (approved)
                                       |
                         Notifications: Discord (existing adapter)
```

### Agent roster

Agents are **profiles** (role + skill bundle + tool grant + budget), not separate programs. All
run on the same Hermes runtime.

| Agent | Role | Scope | Tools (read-only unless noted) | Trigger |
|---|---|---|---|---|
| **Hermès** (concierge) | `concierge` (new) | Platform | All knowledge-plane MCP tools; can delegate to specialists | Chat |
| **Sentinelle** | `security` | Platform + each project | Inventory, advisories, findings | Watch schedule, new advisory, new deploy |
| **Auditeur** | `security` | One project | Diff, scanner results, findings | Push / PR via GitHub App |
| **Éclaireur** | `research-marketing` | Owner-defined | Web fetch through broker allowlist, notes | Owner watch schedule |
| **Opérateur** | `operations` | One project or platform | Redacted logs, metrics, incidents, deploy timeline | Incident opened, on demand |
| **Codeur** | coding runner | One repository | Worktree (write), tests; PR **after approval** | Approved plan |
| **Relecteur** | `security` | One coding result | Patch, test log | After Codeur, before PR approval |

## 5. CVE watch (Sentinelle) in detail

### 5.1 Inventory — what we own

Stored as normalized components (`purl`, version, ecosystem, location, direct/transitive,
runtime/dev) tied to an **asset** and a snapshot.

| Asset | Source | Collector | Refresh |
|---|---|---|---|
| Deployed app images | Zot digest of each running cell | `syft` → CycloneDX, kept per digest | On deploy + nightly |
| Project source deps | Lockfiles at the deployed commit (and `main` head) via GitHub App | `osv-scanner` lockfile extraction (`bun.lock`, `package-lock`, `pnpm-lock`, `requirements`, `Cargo.lock`, `go.sum`…) | On push + nightly |
| Platform itself | This repo's `bun.lock`, Hermes Python lock, runner CLIs | Same, from the deployed checkout | On deploy |
| Platform services | PostgreSQL 17/18, Caddy, OpenBao, Zot, Jenkins core + plugins, Docker, gVisor, Trivy | Version probes (fixed commands, read-only) | Daily |
| OS packages | Proxmox host, `pro`, `games`, `work` VMs | `dpkg-query` via a fixed read-only collector unit per VM, pushed to the control API | Daily |
| Game servers / bots | Luanti, Discord bots images | `syft` on their images | Daily |

Change in `build-app.sh`: keep the full Trivy/Syft package list (CycloneDX) as build evidence
instead of counts only.

### 5.2 Advisories — what is known

Mirror locally; **do not send our inventory to third-party APIs** (it reveals our stack).

| Source | Use | Refresh |
|---|---|---|
| OSV per-ecosystem `all.zip` + modified-ID deltas | Primary database (includes GHSA, PyPA, RustSec, Go, Debian, Ubuntu, Alpine) | Hourly delta, weekly full |
| CISA KEV JSON | "Exploited in the wild" flag | Every 6 h |
| FIRST EPSS daily CSV | Exploitation probability | Daily |
| NVD API 2.0 | CVSS vectors and CPE when OSV lacks them | Hourly, rate-limited |
| Upstream release feeds (GitHub releases of our components) | Fixed versions, EOL, release notes for the concierge | Daily |
| endoflife.date | Runtime / OS end-of-life | Weekly |

Downloads run in the work VM with egress limited to those hosts; the control API imports only
validated JSON.

### 5.3 Matching and priority

A deterministic matcher joins components × advisories on every inventory or advisory change and
produces **findings** keyed by `(asset, component, advisory)`. Priority is computed, not guessed:

```text
priority = severity (CVSS)               — base
         + KEV listed                     → always P1
         + EPSS ≥ 0.1                     → raise one level
         + asset exposed publicly         → raise one level
         + dev-only / not in image        → lower one level
         + fix available                  → flag "actionable"
```

Lifecycle: `new → triaged → (fix_proposed → fixed) | waived(until, reason) | false_positive`.
A finding is `fixed` only when a later inventory snapshot no longer contains the vulnerable
version. A waiver expires and re-opens the finding automatically.

### 5.4 Hermes triage

For each new P1/P2 finding, Sentinelle runs a bounded task (budgeted per run) that:

1. Reads the advisory, the component's usage in the project (import sites from the repo index),
   the asset's exposure and the deploy history through MCP tools.
2. Writes a French note: what it is, whether the vulnerable code path is plausibly reachable,
   urgency, recommended fix (version), and its confidence.
3. Proposes a remediation plan (Codeur bump + tests + Relecteur) into the **inbox** — never runs it.

Reachability stays an explicitly labeled model opinion; it never lowers the computed priority on
its own.

### 5.5 Notifications

- Immediate Discord alert: new P1 (KEV or critical on a public asset), with a console deep link.
- Daily digest: new P2/P3, fixed, waivers expiring within 7 days.
- Weekly report artifact: posture per project, trend, oldest open findings.
- Silence when nothing changed. Delivery reuses the Discord adapter and its redaction; findings
  go through a durable outbox like incidents (the existing `notify()` path is fire-and-forget and
  unused in production).

### 5.6 What the chat can then answer

> « Est-ce qu'un de mes projets est vulnérable à la CVE-2026-XXXX ? »

Hermès calls `advisories.get`, `inventory.whoUses(purl, range)` and `findings.list`, then answers
with the affected assets, deployed versions, the fix and a link to each finding. If the advisory
is not in the mirror yet, it says so instead of guessing.

## 6. Watch engine (all watchers)

A **watch definition** is an owner-authorized standing grant:

```text
watch: id, name, agent profile, skill@version, scope (platform | project/env),
       schedule (cron, timezone), triggers (event types), tool grant (read-only set),
       budget per run + per month, notification policy, enabled, expiry, revision
watch_run: id, watch revision, trigger, status (Foundation lifecycle), cost,
       evidence, delta vs previous snapshot, artifacts, notification ids
```

Host: an in-process watch scheduler in the control API, beside the orchestration scheduler (the
platform Inngest engine is not enabled on the server). It only decides *when*; each Hermes run is
admitted through Foundation like any task, and Hermes' native cron stays disabled.

Rules: editing a definition creates a new revision and needs owner confirmation (passkey for
scope/budget increases). An agent cannot create or enlarge a watch; it can **propose** one into
the inbox. Runs cannot overlap per watch. Missed schedules while the server was down run once,
not N times. A global and per-agent pause stops new admission and asks running work to stop.

Built-in watchers (shipped disabled except the first three):

| Watch | Kind | Default |
|---|---|---|
| Advisory mirror sync | Deterministic | On, hourly |
| Inventory refresh | Deterministic | On, nightly + events |
| CVE triage (Sentinelle) | Hermes | On, on new P1/P2 |
| Dependency freshness / EOL | Deterministic + Hermes summary | Weekly |
| Secrets in repos (gitleaks) | Deterministic | On push |
| SAST (semgrep) + LLM diff review (Auditeur) | Mixed | On push |
| TLS / domain expiry | Deterministic | Daily |
| Platform component releases (Hermes, Bun, PostgreSQL, Caddy, OpenBao, Proxmox, Jenkins) | Hermes summary | Weekly |
| Incident investigation (Opérateur) | Hermes | On incident opened |
| Backup freshness | Deterministic | Daily (overlaps the backup work in progress elsewhere: coordinate) |

**Custom owner watches** (e.g. competitive watch): the console form takes a name, an objective
prompt, sources (URLs, RSS feeds, search queries), a schedule, output format and budget. Éclaireur
fetches only through the broker (owner allowlist + global denylist, size and count caps), keeps
a snapshot per source and reports source-linked deltas. Reusable as a template.

## 7. Agents and sub-agents

Two levels, both bounded by the egress broker, which pre-debits every model request:

1. **In-task delegation** (light): a Hermes task may spawn up to N read-only child agents
   (native Hermes delegation, same tool grant or a subset, shared task budget). Use: concierge
   asks Sentinelle and Opérateur in parallel. Requires re-enabling native delegation under the
   broker and recording each child in the usage journal.
2. **Platform plans** (heavy): the existing approved DAG, extended with **parallel dispatch**
   (configurable width), a larger step cap, and Hermes-proposed plans. Read-only plans matching a
   standing policy may run without per-plan approval; plans with a coding step still need one.

Coding path to a merged fix:

```text
finding → Sentinelle proposal → owner approves plan
  → Codeur (real model, work-VM sandbox): bump, install, typecheck, tests → patch
  → Relecteur: adversarial review of patch + test log
  → inbox: "open PR" (exact patch hash) → owner approves
  → GitHub App pushes branch godseye/fix-<finding> and opens PR (never merges)
  → CI runs → merge by owner → next inventory snapshot marks finding fixed
```

New authority needed: `repository.branch.push` restricted to the `godseye/*` namespace and
`repository.pull_request.open`, each bound to an exact patch digest. Merge and deploy stay out.
This needs the GitHub App to request `contents: write` and `pull_requests: write` (today
`contents: read`) and new allowlisted transport routes; the write token should be minted only
for the approved push, scoped to one repository.

## 8. Hermès chat (concierge)

- **Platform scope**: a concierge profile not bound to one project, with read-only tools across
  projects; deep work is delegated to a project-scoped specialist.
- **Grounding over memory**: answers cite findings, runs, deploys and notes by link. Long-term
  memory is an owner-visible notes store (editable, deletable), not Hermes self-learning.
- **Context**: replace the four-exchange cap with a rolling summary plus retrieval from the
  conversation history, under the same per-turn budget.
- **Actions from chat**: "run this watch now", "prepare a fix", "create a watch" become inbox
  proposals the owner approves on the same screen.

MCP tools exposed by the knowledge plane (first set): `projects.list`, `projects.get`,
`deploys.timeline`, `inventory.whoUses`, `inventory.components`, `advisories.get`,
`advisories.search`, `findings.list`, `findings.get`, `watches.list`, `watch_runs.latest`,
`incidents.list`, `logs.search` (redacted, scoped), `notes.search`, `notes.write` (concierge only).

## 9. Console

Today `/hermes` (`components/agents-panel.tsx`) has five views: Conversations, Plans, Tâches,
Code, Profils; `/agents` and `/security` are legacy redirects. Proposed evolution of the same
workspace (mobile-first, bottom bar on phones; Profils becomes Agents, Code folds into Tâches):

| Screen | Content | Key actions |
|---|---|---|
| **Hermès** | Chat, default entry on phone; conversation list; inline cards for findings/runs | Ask, attach a project, approve proposals inline |
| **Agents** | Roster cards: status, current task, monthly spend vs budget, skill versions | Pause/resume, edit budget, open history |
| **Veilles** | Watch list with last run, next run, last delta, enabled toggle | Enable/disable, run now, edit, create from template |
| **Sécurité** | Findings board by project/asset, filters P1–P4, KEV, actionable | Triage, waive (expiry), propose fix, ask Hermès |
| **Tâches** | Live list of every run (watch, chat, coding, plan) with lifecycle | Stop, reconcile unknown, open evidence |
| **Inbox** | Pending proposals and approvals | Approve (passkey), reject, edit |
| **Coûts** | Spend per agent/watch/project, budget burn | Set caps |

The dashboard-ergonomics work happening in parallel introduces `ds/layout.tsx` and new layout
styles; these screens should be built on it after that work lands, not before.

Phone access: the console is WireGuard-only. Using it from a phone means a WireGuard profile on
the phone; Discord alerts carry deep links that open once the tunnel is up.

## 10. Server activation (prerequisite for every line)

1. Install Hermes, runtime and tools as the service user (`hermes:install`,
   `hermes:runtime:install`, `hermes:tools:install`), `loginctl enable-linger`, then the ready
   units and the control API drop-in with `@@WORKSPACE@@` rendered.
2. Store the OpenAI key under `bindings/hermes` in OpenBao; give the renderer its own read-only
   AppRole; restart the control API.
3. Re-check model names and prices (`gpt-6-luna`, coding models) and renew the expired broker
   price catalog; record a reviewed price revision.
4. Egress allowlist: model endpoints only for Hermes and runners; advisory hosts only for the
   mirror job in the work VM.
5. Qualify the work-VM coding sandbox (I10a: egress allowlist + owner acceptance file) so runners
   leave `available:false`.
6. Enable `godseye-jobs` (platform Inngest) and configure one Discord channel.
7. Real model call under budget; then a task that completes with the owner PC off (F22).
8. Re-run native proofs against the current source closure (ADR-019 note).

Binding model change for the concierge: today a key is bound to one project/environment/role.
The concierge needs a **platform-scope** binding (one key, platform role) whose tools enforce
per-project scope server-side.

## 11. Security model

- No agent receives production credentials, the Docker socket or OpenBao tokens.
- Tool grants are per profile and per watch; MCP tools enforce scope server-side, not by prompt.
- Untrusted content is wrapped and labeled; a tool result can never contain an approval.
- Redaction before logs reach a model; no secret values in prompts, notes or findings.
- Kill switch: one owner action pauses all admission and requests stop of every running task.
- Monthly hard caps per agent and global; exceeding one pauses the agent and alerts.

## 12. Roadmap

| Milestone | Delivers | Rubric lines | Cumulative |
|---|---|---|---|
| **M0 Activation** | §10 on the server, real call, PC-off task | R1 | 10 |
| **M1 Knowledge plane** | Inventory collectors, SBOM retention, advisory mirror, matcher, findings tables + API | R3, R4 | 30 |
| **M2 Sentinelle** | Findings lifecycle, priorities, Discord delta alerts, Hermes triage | R5, R6 | 45 |
| **M3 Concierge + console** | MCP tools, platform-scope chat, Veilles/Sécurité/Tâches screens, mobile | R2 | 55 |
| **M4 Watch engine** | Definitions, schedules, run now, budgets, custom watches, Éclaireur | R7, R8 | 70 |
| **M5 Coding army** | Real-model runners, parallel plans, Relecteur, PR authority, Auditeur on push | R9, R10, R11 | 90 |
| **M6 Hardening** | Kill switch, caps, 72-hour soak, unknown-run drills | R12 | 100 |

The rubric counts live evidence only, so today's locally implemented work scores 0 on it; the
audit's 25% credits that implementation. M0 and M1 can run in parallel; M5 can start once M0 is
done; M6 items should be built alongside each milestone and only *proven* at the end.

ADRs: **ADR-022** vulnerability knowledge plane and CVE archive; **ADR-023** watch engine,
standing passive grants and kill switch; **ADR-024** deterministic Hermes grounding and skills (a
live MCP tool loop and native delegation stay deferred); **ADR-025** parallel plans, lockfile reads
and owner-approved pull requests.

## 13. Decisions taken on the owner's behalf (2026-12-06)

The owner delegated these; each can be revisited without code changes unless noted.

1. Models and budget: keep the existing allowlist (`gpt-6-luna` for Hermes, `gpt-5.4-mini` /
   `claude-haiku-5-5` for runners). Hermes watches default to $0.05 per run and $2 per rolling
   30 days each; deterministic watches cost nothing. A stronger concierge model needs a price
   review and an allowlist change.
2. PR authority: each pull request is approved individually with passkey step-up and the exact
   patch digest. No standing PR policy.
3. Infra collectors: fixed read-only `dpkg-query` collectors on the host and VMs, run by systemd
   timers; installing them is an explicit owner step in the activation runbook.
4. Alerts: Discord (existing adapter). New findings at or above P1 notify immediately; other
   watch deltas notify once per run when something changed.
5. Hermes stays pinned to `0.23.1`; native delegation and MCP stay disabled (ADR-024).
6. Phone access stays through WireGuard; the new screens are mobile-first.
