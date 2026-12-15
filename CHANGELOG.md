# Changelog

## [Unreleased]

## [0.13.0] - not released yet

### Faster CI and pull request checks (ADR-031)

- Build agent `godseye-work`: 6 vCPU (was 2) and one executor, so one heavy build runs at a time. Vitest uses 4 workers on CI (`GODSEYE_VITEST_WORKERS`, default 2 elsewhere). A platform build went from 25 min 30 s to 12 min 56 s with all 2879 tests and 12 browser projects passing (ledger entry 044).
- Pull request checks, **prepared and not enabled**: job `godseye-platform-prs` (every pull request merged with its target, no forks, commit status `continuous-integration/jenkins/pr-merge`), `p23-install-github-branch-source.sh` and `p23-enable-pr-checks.sh`. They need a GitHub App created by the owner; procedure in [Pull request checks](docs/operations/ci-pr-checks.md).
- Records: ledger entries 042 to 044 (Boards private hosting, 6 vCPU change), ADR-031 measurements.
- No application code, API or migration change.

## [0.12.0] - 2026-12-10

### Jenkins insights on the console

- _Plateforme › Livraison › Builds de la plateforme_: each build row opens _Étapes et tests_, with the pipeline stages (status, duration) and the failed JUnit cases with the head of their message. A missing plugin or a build without a test report is stated, never shown as empty.
- New _Tendances des builds_ panel: success rate over 7 and 30 days, median duration, mean time to recovery, a duration chart of the last 60 builds coloured by result (with an accessible table), flaky tests and most failing tests over 30 days. The controller records each finished platform build in its own database (migration `0037_platform_build_history`, 400-day retention), since Jenkins keeps only 30.
- _Lancer un build_ for `godseye-platform` and `godseye-platform-candidate` (branch input) when the optional trigger binding exists: fresh passkey required, idempotent, audited (`jenkins.build.started` / `jenkins.build.refused`). The Jenkins identity can only build those two jobs.
- Control API `1.29.0`: `GET /infrastructure/jenkins/insights`, `GET /infrastructure/jenkins/jobs/:job/builds/:number`, `POST /infrastructure/jenkins/jobs/:job/builds`; the connected Jenkins view adds `triggers`.
- Jenkins: plugin `pipeline-rest-api` 2.41 (image `plugins.txt` and guest install), start-only identity `JENKINS_TRIGGER_ID` in JCasC with per-job grants. Server steps: `p22-install-jenkins-insight-plugins.sh` (checksum-pinned download, the guest has no `jenkins-plugin-cli`), then `p22-platform-jenkins-trigger.sh`, then restart the control API. `pipeline-graph-view` is not added: its current release needs Jenkins 2.589.

### Native job engine (ADR-030)

- Each job cell selects an engine: `native` or `inngest`. Native cells need no workflow server, keys, Redis or workflow database. Foundation claims their cron fires and the cell's bridge admits application events directly, acknowledging the source only against the durable admission receipt.
- `GODSEYE_JOB_CELLS` configures cells per engine. The legacy `GODSEYE_INNGEST_CELLS` still means Inngest for every entry. Setting both is refused.
- Control API `1.28.0` adds the engine state `local_native`. The console labels native cells and keeps manual triggers enabled for them.

### Console accounts and per-project access (ADR-029)

- Roles: _Propriétaire_ (unique, local recovery), _Administrateur_ (whole platform, manages members) and _Membre_ (granted projects only, as _Lecture_ or _Contribution_).
- _Réglages › Comptes et accès_: invite a person, choose role and projects, copy the one-time activation link (72 h, registers their own passkey), edit, reissue or reset access after a lost key, suspend, reactivate, delete. Every action needs a fresh passkey confirmation and is audited (`account.*`).
- Each project has an _Accès_ tab to grant or remove members. Members get a reduced console (projects and their own account); project tabs, the rail, the command palette and shortcuts follow the role.
- _Réglages › Mon compte_ replaces _Accès propriétaire_ and adds the display name.
- API: members are checked against an explicit route allowlist (403 elsewhere); suspended accounts cannot sign in and lose their sessions.
- Control API `1.27.0`: `GET/POST /accounts`, `PUT /accounts/:id`, `POST /accounts/:id/{invitation,suspend,reactivate,remove}`, `PUT /owner/profile`; authenticated `/owner/status` adds `account` and `access`. Migration `0036_console_accounts`.

### Boards (Excalidraw): live co-editing and Godseye integration

- Live co-editing: element-level saving replaces whole-scene optimistic concurrency. Each push carries only the changed elements, the server merges them under a row lock with Excalidraw's version/nonce rule (stale copies never win, concurrent editors of different elements both keep their work) and relays them on a members-only server-sent event stream. Presence, colored cursors and selections, reconnect with resync, 24-hour tombstones for deletions, and immediate stream closure on removal, deletion or role change. The `CONFLICT` reload banner is gone.
- Godseye look: console design tokens (drift test), shared `godseye-theme` light/dark preference, amber editor skin, Godseye main menu and welcome screen; Excalidraw+, social and AI-service entries removed.
- Canvas fonts are served by Boards itself instead of `esm.sh`; the editor makes no third-party request.
- The console sidebar links to Boards (new tab), with the address derived from the console's host.
- `bun run test:e2e:boards`: two-browser journeys for live editing, viewers and access changes, plus the no-third-party-request check. See [Boards](docs/development/boards.md).

### Boards hosting (prepared, not executed)

- `p21-install-boards.sh` hosts `apps/boards` on the pro guest: its own system user and sandboxed unit (`vite preview`, `NODE_ENV=production`, loopback only), a `godseye_boards` database on the backed-up control cluster with a nightly logical dump, a root-only env file for the auth secret and database URL, and a Caddy site with unbuffered server-sent events on `/api/boards/*/events`. Defaults: `boards.godseye.lucasschimmel.fr`, WireGuard-only with a DNS-01 certificate, self-registration closed.
- `p21-boards-signup-window.sh` opens a self-closing sign-up window; `p21-check-boards.sh` checks TLS, exposure, sign-up policy, sign-in and the live stream through the edge; `bun run test:e2e:boards-hosted` runs the browser journey against the hosted instance.
- The edge Caddyfile imports root-owned static sites from `sites.d/`; the pro guest firewall lets the edge reach Boards on `172.30.0.1:4500`; platform deploys rebuild and restart Boards where it is installed. Procedure: [Boards hosting](docs/operations/boards-hosting.md).

### Server component versions (2026-12-10)

- Pins follow the servers upgraded on 2026-12-10: OpenBao 2.7.3 (security fixes), Zot 2.1.24, Trivy 0.77.0, Inngest CLI 1.53.0 (installed to `artifacts/tools/inngest-1.53.0`) and SDK `inngest` 4.27.0, Bun 1.4.5, guest Node.js 24.24.0 (security release), gVisor `runsc` 20261207.2, pgBackRest 2.60.1 for cells (`/opt/pgbackrest-2.60.1`), the Luanti image `5.18.1-ls56`, and the local Jenkins image 2.580.3 with plugins fixed for the 2026-11-25 and 2026-12-09 advisories.
- Cell and isolation fixtures move from `alpine:3.21` (end of life 2026-11-01) to `alpine:3.25`, pinned by digest.
- The work VM egress allowlist turns APT SRV lookups off: they sent APT to a mirror name outside the allowlist, so Debian indexes on `godseye-work` had silently stayed stale since 2026-11-16. The work VM installer accepts `GVISOR_KEY_FILE` because `gvisor.dev` is not on that allowlist.
- Fix: an application store pool no longer crashes its process when the cell PostgreSQL restarts and closes idle connections (SQLSTATE 57P01).

### Public edge over IPv6

- The public edge answers on the routed IPv6 and `godseye` / `*.godseye` have AAAA records (applied on the server on 2026-12-10, ledger entry 038).
- The external observer checks the IPv6 edge and the closed admin ports through Globalping probes.

### CI pipeline (ADR-031, first step)

- Static checks, audit and build run first; tests, browser journeys and the `runsc` laboratory then run in parallel. Boards journeys now run in CI.

## [0.11.0] - 2026-12-09, and earlier releases

Everything below is already on `main` (releases formerly named 1 to 5.6).

### Hermes navigation

- The CVE archive moves from the main Hermes bar to a sub-section of _Sécurité_ (_Constats_ / _Archive CVE_). `/hermes?vue=archive` links and CVE dossier links keep working.

### Conversation-first Hermes (ADR-028)

- _Nouvelle conversation_: pick the model, then the scope (one environment, a whole project, or all projects), then write; the conversation is created on the first send. No profile has to exist first: the server reuses a matching profile or creates a server-owned one with default limits and no tools. Every provider is listed, and every model or scope that cannot run says why (no reviewed price, no key for this scope, runtime, pause, price ceiling, platform budget).
- _Changer de modèle_ between turns within the same scope; _Reprendre la conversation_ re-pins a stale server-owned profile.
- _Tous les projets_ runs only on a key written with `p19-hermes-binding-write.sh --platform`, read-only (no tools, no proposals), with platform grounding by default, and requires a usage budget for API billing. Environment and platform keys never serve each other.
- `p19-hermes-binding-write.sh --append` adds an entry to an existing provider document under check-and-set and refuses duplicates; the admin session asks for the scope and always appends.
- Control API `1.26.0`: `GET /agents/conversations/options`, `POST /agents/conversations/:id/model`, new body for `POST /agents/conversations` (legacy body accepted). Migration `0035_conversation_profiles`.
- Deploy before writing any platform binding entry: older APIs reject the new `scope` field.

### Reviewed prices and subscription billing (ADR-027)

- Reviewed price catalog shipped with the release: 23 models across OpenAI, Anthropic, Gemini, Mistral and OpenRouter, list prices read on the official pages on 2026-12-07 (expiry 2027-03-07; Gemini 3.8 Flash 2027-01-01). The owner applies it once with `POST /usage/prices/catalog` or the console _Appliquer les tarifs revus_; entries are immutable revisions and re-applying is a no-op.
- Prices may carry a long-context tier (`longContext`): past the threshold the whole request is estimated at the higher rates, and the Hermes broker caps prompts at the threshold so reservations always bound the charge. A zero token count no longer needs a rate, so a missing cache price stops nulling estimates. Reasoning tokens are priced at the output rate.
- The coding broker price window is renewed after re-review (2026-12-07 to 2027-03-07).
- Billing modes per provider: OpenAI agents may run on a ChatGPT subscription through OpenAI's "Sign in with ChatGPT" plan-usage route; Anthropic stays API-key only. See [Hermes subscriptions](docs/development/hermes-subscriptions.md).

### Multi-provider Hermes models (ADR-026)

- Agent profiles choose a provider (OpenAI, Anthropic, Google Gemini, Mistral, OpenRouter) and a model; only pairs with a reviewed, unexpired usage price are selectable (`AGENT_MODEL_UNPRICED`), and profiles whose limits cannot afford one attempt are refused (`AGENT_MODEL_UNAFFORDABLE`).
- The egress broker targets one fixed host per provider, translates natively to the Anthropic Messages API, forwards only an allowlist of request fields, and reserves cost from the task's frozen price instead of hardcoded rates.
- One OpenBao binding per provider (`p19-hermes-binding-write.sh --provider`); keys are selected by project, environment, role and provider.
- Migration `0033_agent_providers`; control API `1.25.0`.

### Hermes agent platform: CVE watch, CVE archive, watches, grounding, pull requests

- Owner API `1.24.0`, migrations `0031_security_knowledge.sql` and `0032_watches.sql`. Plan: [Hermes agent platform](docs/plan/hermes-agent-platform.md); decisions ADR-022 to ADR-025.
- **Vulnerability knowledge plane** (ADR-022): inventory snapshots per asset (images, repositories, platform, hosts) from lockfiles (`bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `requirements.txt`, `Cargo.lock`, `go.sum`), CycloneDX SBOMs and `dpkg-query`; OSV advisories, CISA KEV and FIRST EPSS signals; deterministic findings (semver, PEP 440, dpkg ordering) with computed priorities P1–P4, waivers with mandatory expiry and automatic `fixed` on a clean snapshot. `POST /security/inventory` accepts up to 8 MiB.
- **CVE archive**: one durable dossier per CVE with an append-only history of OSV, NVD, CISA KEV, EPSS and CERT-FR sources and analyses (deterministic, Hermes, owner). CERT-FR avis/alertes and KEV entries are stored as bulletins linked to CVEs.
- **Public feeds**: one guarded client (https, fixed host allowlist, no cross-host redirects, byte/time caps, fixed failure codes). Enabled in server mode, or locally with `GODSEYE_SECURITY_FEEDS=on`; optional `GODSEYE_NVD_API_KEY_FILE`. See [security feeds](docs/development/security-feeds.md).
- **Watch engine** (ADR-023): built-in watches (advisory sync, CERT-FR bulletins, inventory refresh, CVE matching, Hermes CVE triage, dependency freshness, platform releases) and owner-defined research watches; schedules, run now, run history, per-run and 30-day budgets, delta-only Discord notifications and immediate alerts for new P1 findings. Agent **kill switch** pausing every new agent, coding, plan and watch admission.
- **Hermes** (ADR-024): chat turns may request a deterministic read-only `security` or `platform` context pack (untrusted, bounded, frozen in the turn hash); new reviewed skills `godseye-security`, `godseye-concierge`, `godseye-research`.
- **Coding** (ADR-025): plans may dispatch up to four ready steps in parallel; GitHub lockfile reads for project inventory; owner-approved pull requests from a successful coding task on a new `godseye/fix-*` branch (requires granting the App `contents: write` and `pull_requests: write`).
- **Console**: Hermès views Veilles, Sécurité and Archive CVE, the kill switch in the header, context selector in the chat, mobile bottom bar.
- **Infra**: `p19-activate-hermes.sh` (server activation with a dedicated read-only bindings AppRole), `p19-hermes-binding-write.sh`, daily inventory collectors with systemd timers, CycloneDX SBOM per app build archived by Jenkins. Runbook: [Hermes activation](docs/operations/hermes-activation.md).

### Notification adapters and Discord

- Owner API `1.23.0`, migration `0030_notification_adapters.sql`: notification channels are an adapter system. `kind` is now `webhook` (the classic signed JSON channel, unchanged) or `discord` (incoming webhook, only `https://discord.com|discordapp.com/api/webhooks/<id>/<token>`). Adding email, Telegram or WhatsApp later means adding one adapter. Discord messages are one embed (title, severity colour, project, short facts), sent with `?wait=true`, mentions disabled and Discord's limits enforced; confirmed only on 2xx. HTTP 429 honours `Retry-After` within the bounded retry policy, otherwise ends as the new failure reason `RATE_LIMITED`. The webhook URL is sealed; views carry only the host and the last 4 characters of the id (`hint`).
- Messages: incident opened, rotation failure, incident resolved (best effort, only after an opening that was notified or unknown), arrival test, and `notify(projectId?, level, title, body)` for later features. A channel may be bound to a project (`projectId`, `projectName`); global channels receive everything. The console panel offers the kind and project choice with French explanations. Qualified on the dedicated server on 2026-12-06: the arrival test and a real backup incident were delivered to a Discord channel. Message polish: the severity is no longer repeated as a field next to the level, and the fixed backup/archive causes are worded in French (other causes keep their recorded summary; the webhook payload is unchanged).
### PostgreSQL cell backups

- Fix: the per-cell pgBackRest units (`godseye-pg-backup-{full,diff,check}@`) run as `postgres` but their helper was installed `root:root 0750` under the root-only `/usr/local/sbin`, so every run failed with `Permission denied` (exit 203). The helper now lives in `/usr/local/lib/godseye/` as `root:postgres 0750`; `p10-install-pg-cells.sh` installs it there and removes the old copy.

- Fix: the weekly off-host VM upload (restic to Backblaze) kept two VM sets (about 14 GB), which exceeded the free 10 GB tier; Backblaze then refused every upload and restic could not even take its repository lock. One set is kept now, and the previous one is removed before the new upload.
- Backup footprint on the free tier: the off-host copy now covers VMs 100 and 200 only (VM 300 keeps its local vzdump), and the control database keeps one full pgBackRest backup, expired by the weekly full.

### Boards (Excalidraw)

- New `apps/boards` workspace: a TanStack Start application embedding the upstream Excalidraw editor, with email/password accounts, several boards per account, owner/editor/viewer sharing and optimistic-concurrency autosave (a stale save is refused, never overwrites). Owner control API unchanged. Local only: it needs a database and volume that the delivery runtime does not yet provide. See [Boards](docs/development/boards.md).
- `bun run typecheck` now also checks `apps/boards` with its own TypeScript project.

### Console redesign

- Console only (owner API unchanged). New information architecture: **Aujourd’hui** (decisions, incidents, unknown results, server state, day ribbon), **Projets**, **Hermes**, **Plateforme** (Serveur, Livraison, Données, Jobs), **Suivi** (Coûts, Journal) and **Réglages**. Former addresses (`/agents`, `/pipelines`, `/databases`, `/jobs`, `/usage`, `/observability`, `/operations`, `/infrastructure`, `/security`, `/access`) redirect to their new place.
- New dark-first design system (light theme available): Geist and Geist Mono, a single amber accent meaning “this concerns you”, and one visual grammar for truth: solid = observed, hatched = declared or estimated, dashed amber = unknown. Feature panels inherit the tokens through a legacy bridge.
- Live sidebar (measured server CPU/RAM, badges from pending decisions, incidents, unknown jobs and running Hermes tasks, session time left), `Ctrl/Cmd+K` command palette and `G` then letter shortcuts.
- Project page: environment switch and tabs (Aperçu, Livraison, Domaines, Backend, Cycle de vie, Réglages); the overview shows the delivery path of the selected environment and its guards with their truth state.
- Hermes is one workspace with views (Conversations, Plans, Tâches, Code, Profils). A sensitive action refused with `STEP_UP_REQUIRED` opens a single passkey sheet and is retried once with the same idempotency key; nothing is retried when the owner cancels.
- The Journal merges the audit chronology (grouped by day, filterable), operations and incidents/telemetry.
- No value is invented: unobserved server metrics, usage and backups are shown as unknown, never as zero or healthy.

### Jenkins build links on recent builds

- `GET /ci/runs` now fills a run's `providerRef` with the Jenkins build URL when a platform build (read-only Jenkins source) reports having built exactly that commit (git plugin revision) and the build URL is on the configured Jenkins origin. A recorded `providerRef` is never overwritten; with Jenkins unconfigured, unreachable or silent about the commit, no link is offered. `PlatformBuild` gains a nullable `commitSha`. The console accepts plain http(s) build links without credentials because the private controller may be http.

### Accessibility (A15 remainder)

- The accessibility suite now also audits populated states (project list and detail, release table with build links, platform builds table), the redeploy confirmation dialog, forms showing validation and server errors, and reflow at 200% zoom (640 px) and 320 CSS px.

### Owner-confirmed restore activation

- Owner API `1.22.0`, migration `0027_restore_activation.sql`: `POST /recovery/environments/:id/activation` fences the source environment, requires an independent provider promotion proof and only then designates a verified held restore as the active environment; the source stays held as evidence. It needs a fresh passkey, exact revisions, the typed name and every coverage acknowledgement. `GET .../activation` now reports derived blockers (`reasons`), required acknowledgements and retained definitions instead of a fixed list. The console shows the form only when a provider can promote. The shipped pgBackRest provider has no promotion capability, so on a real stack activation stays blocked (`PROMOTION_UNAVAILABLE`); verified with a fixture provider only.

### Notification channels

- Owner API `1.21.0`: `GET/POST /notifications/channels`, `POST /notifications/channels/:id/test` and `/remove`. Owner webhook channels (https, port 443, public names only, connect-time DNS validation, no redirects, bounded retries) deliver incidents and rotation alerts; an arrival test sends a real event. Create, test and remove need a fresh passkey. The URL and signing secret are sealed (AES-256-GCM) and never returned, logged or audited. The console reports `confirmed` only for a 2xx answer and `unknown` when a send may have reached the receiver. Migration `0026`. No SMTP adapter: no contract exists. Not qualified against a live receiver.

### Release visibility

- Console only (owner API unchanged): the CI/CD page lists the current release and deploy health per environment from the delivery journal and the latest builds, with a Jenkins link only when a build reference is recorded as a plain https URL. No redeploy or restart control was added because the existing operation and delivery intents contain no restart.

### Domain TLS expiry

- Owner API `1.20.0`: every `GET /domains` item carries `tls` (`state` valid, expiring within 14 days, expired or unknown; nullable `expiresAt`; `reason` when unknown). The date comes from a read-only, 3 s TLS handshake to the platform edge address with the registered host as SNI, only for served bindings whose DNS resolves to the edge, cached 60 s; with no probe (local mode) the state is `unknown` with a reason and no date is invented. The console Domaines table shows the expiry with a French warning badge. Not qualified against a live edge.

### Backup cadence

- Owner API `1.19.0`: the server observation host digest now carries the host's recorded off-host (B2) copy state. The databases page shows a real backup cadence panel (last full, differential and WAL-check age per cell, pgBackRest repository check result, host B2 copy state) and the last platform-verified restore. Restore drills run on the host are not machine-recorded, so they are reported as absent rather than inferred.

### Domain overview

- Added owner API `1.18.0` with read-only `GET /domains`: every non-removed custom domain across projects with project and environment names and its verification state. The console lists them on the infrastructure page. Certificate expiry is intentionally not reported because the edge exposes no per-host certificate state.

### Server observations

- Added owner API `1.17.0` with read-only `GET /infrastructure/server`: CPU load, memory, uptime, the pro VM and cell data disk usage, OpenBao seal state, per-cell pgBackRest status ages and a digest of the host health file when it is readable. Every source that is unconfigured, unreadable, unreachable or stale is reported as `unknown` with a reason. The console gains a "Serveur" panel on the infrastructure page and overview tiles. Optional settings: `GODSEYE_OBSERVE_ROOT_PATH`, `GODSEYE_OBSERVE_CELL_DATA_PATH`, `GODSEYE_HOST_HEALTH_FILE`, `GODSEYE_PG_BACKUP_STATUS_DIR`.

### Custom domains and external observer

- Added per-environment custom domains (owner API `1.16.0`, migration `0025_project_domains.sql`, ADR-020): DNS (CNAME/A) or TXT ownership verification through an injectable resolver, fresh-passkey add/remove, five-domain limit, Caddy `ask` guard with on-demand HTTP-01 and a file-per-route domain publisher with rollback. Not qualified against live DNS/TLS.
- Edge Caddy now answers 404 for unknown hosts, and `.github/workflows/external-observer.yml` adds a five-minute external uptime observer (no secrets, no third-party actions). Jenkins remains the build system.

### Usage, observability and incidents (local)

- Added trusted physical model-attempt intent/outcome accounting acknowledged before upstream POST, exclusive token categories with raw totals/cache TTL, immutable reviewed prices and honest unknown totals. Conservative Foundation charges remain separate and are never refunded by reconciliation.
- Added scoped rolling monetary/rate/concurrency budgets, owner period invoice imports/reconciliation, SQL-filtered keyset pages and independent summaries, conservative evidence retention and actual provider/tool resource observations.
- Added strictly source-bound structured telemetry, local process/filesystem metrics, freshness, real operational Overview/project timelines and seven-day log/thirty-day metric retention. Remote host metrics and producer continuity are explicitly unavailable/unknown.
- Extended existing incidents with nullable scope and exact detector-owned coverage, plus a bounded durable notification outbox with claim-before-delivery and unknown/no-blind-retry recovery. Private notifier/independent observer adapters default to unconfigured; no actual messages were sent.
- Added owner API `1.15.0`, migrations `0023_usage.sql`/`0024_observability.sql` and typed owner-client methods. The requested local software is complete and locally verified: 76 new focused cases, five browser journeys, six selected behavioral mutation kills, independent review with zero open findings and static/build/smoke gates passed. Related regressions and current native composition are recorded separately; full current-source Coding KVM qualification remains open. See [operations](docs/development/usage-observability.md) and [verification](tests/STRATEGY.md#local-e08-usage-observability-and-incidents--2026-11-14).

### Approved agent orchestration (local)

- Added immutable single-project/environment DAGs of at most twelve Hermes/coding/clarification steps, frozen hashes/revisions/epoch, aggregate reservation ceilings and finite authority windows. Recent-passkey owner approval binds the exact content; agents/services cannot approve themselves.
- Added durable serialized service delegation through real Foundation admission, retained child identities, explicit bounded inert dependency-result handoff, protective cancellation and read-only unknown/no-replay reconciliation.
- Added successful current Hermes strict whole-output pending proposals (automatic extraction or owner import), plus answered clarification creating a new pending remaining-effectful suffix with inert provenance and no completed-prefix replay.
- Added owner API `1.14.0`, automatic migration `0022_orchestration.sql`, typed-client methods and responsive console controls. The requested local orchestration software is complete and locally verified; deployed/native-provider qualification, paid entitlement/E08, E09, native vendor paused-tool parity and separately authorized E05 previews/connectors remain distinct. No automatic deployment/publication or broad native Hermes approval is introduced.

- Verified 60 new focused and 656 disjoint relevant regression passes (one legacy opt-in skip), two desktop/mobile browser journeys, three selected mutation kills, independent security/source review with zero open findings and canonical static/contracts/build/smoke gates. This is related local evidence, not a whole-repository or deployed-provider acceptance run. See [final evidence](tests/STRATEGY.md#local-e07-orchestration--2026-11-14).

### Codex and Claude Code runners (local)

- Added immutable owner repository/commit preparations, Foundation-backed coding admission, exact source verification, budget/resource bounds, logical worktree history, cancellation and read-only unknown-task reconciliation.
- Added separate private API-only Codex/Claude Code bindings, pinned local KVM/CLI asset installers and opt-in setup commands. Default execution stays unavailable without current physical/source/resource/price proof. No desktop subscription OAuth material is reused.
- Added owner API `1.13.0`, migration `0021_coding.sql`, owner console controls and bounded inert patch/test-log downloads. CLI summaries, actual tests, usage and unavailable previews remain separate evidence. No automatic commit, push, merge, deployment or publication occurs.
- Added owner-visible editable runner-specific reservation proposals ($0.50 Codex/$0.10 Claude), preserving manual edits without increasing project budgets or changing Hermes defaults.
- Verified 1,513 disjoint ordinary cases (1,426 existing plus 87 new), with 28 legacy default-native skips; three additional opt-in native composition cases passed in 123.946 seconds. Separate broker/source/readiness checks and two coding browser journeys pass.
- Both actual pinned CLI edit/test chains passed in local KVM against scripted models; three actual Foundation/provider/controller/broker/KVM composition cases passed with only upstream HTTPS replaced by a trusted fixture; no paid request occurred. No paid vendor call, dedicated-host qualification or complete E07/V1 acceptance is claimed. See [coding runner operations](docs/development/coding-runners.md).

### Task-scoped Hermes data tools (local)

- Added five opt-in trusted scratch/artifact UTF-8 tools with an owner profile ceiling, explicit immutable task/chat-turn grants and copied inputs. Missing grants preserve the legacy no-tools/single-request default.
- Added a finite model/tool loop with total task cost reservation, durable per-call intentions, unknown/no-replay recovery and exact invocation/OCI cleanup. Actual artifacts use successful nonrevoked/stopped settlement and inert owner downloads.
- Added a pinned gVisor trusted-helper runtime with verified outer cgroup bounds and explicit local installation/foreground bootstrap. Native Hermes/model execution stays outside the sandbox. Arbitrary shell/build, I10 KVM, coding runners and deployed-host qualification remain open; E07 is partial.

- Verified the tool continuation with 1,426 default regression passes, 28 default-native skips, 11 new plus two selected legacy actual-native passes, three browser journeys and five selected mutation kills. The 66 new ordinary cases are included in the global total. Lint/types/API 1.12 contracts, final build/first-attempt smoke and independent reviews passed with 68 frozen production hashes unchanged. Current WSL manager unavailability remains fail-closed; no paid call, dedicated-server action or Git publication occurred.

### Advanced Hermes chat (local)

- Added scoped persistent conversations with genuine incremental native Runs streaming, bounded successful context, durable cursor replay/reset and owner reauthentication/backpressure limits. Lost send responses retain their original body/key across conversation revision changes.
- Added immutable private text artifacts with digest-verified inert downloads, and an exact existing-plan proposal inbox using atomic real Foundation owner approval. Rejection/history remain available after profile changes; approval may resume an existing waiting operation but does not enqueue a new plan.
- Added API `1.11.0`, migration `0019`, regression/native/browser tests and isolated selected mutation checks. Native tools/session-wide approvals, new agent-created plans, coding runners, paid-provider accounting and dedicated-host qualification remain outside this slice.

### Agent Center (local)

- Added owner-only project/environment-bound Hermes role profiles, configuration/pause/resume, task launch/history and bounded dashboard polling. The initial allowlisted model is `gpt-6-luna`; no paid model call is part of qualification.
- Added opt-in private provider bindings, a separately frozen native API execution environment and correlated Runs transport. Tasks reuse Foundation leases, heavy admission, grants, reservations and audit rather than creating a second scheduler.
- Added bounded no-tools tasks, protective stop, uncertainty retention and read-only reconciliation. Generic cancellation/epoch revocation cannot publish a later model result. Conservative reservations are not provider invoice reconciliation.
- Advanced the owner control API to `1.10.0`. Full chat/artifacts/approval inbox/general tools/coding runners and dedicated-server qualification remain open; the validation record distinguishes real native execution from model fixtures.

### Hermes local setup

- Added a pinned Hermes 0.23.1/CPython 3.14.9 installer with frozen minimal dependencies, immutable provenance, interrupted-install refusal and offline real-package inspection. No model call or global service is created.
- Added operations, security and research-marketing role templates, OpenAI API preference, a versioned first-party bootstrap skill catalog and independent declared-scope immutable profile snapshots. Exact CAS promotion/retained rollback and private filesystem guards are local setup capabilities. Mutable run homes, owner/Agent Center integration and the rest of E07 execution remain pending; E09 operational skills are intentionally deferred.

### Documentation

- Added the E06 detached-supervisor and external-persistence implementation contract, supported persistent local PostgreSQL/Redis provisioning, per-cell first-party workers, private control/storage bindings and independent platform engine. Full local regression, all eleven opt-in native cases, selected mutations, frozen source review and canonical build/smoke pass. Earlier green checkpoints do not cover later changes. Native process durability does not qualify the dedicated host, hostile-code containment or coordinated recovery.
- Updated the specification, plan and operator guides for control API `1.9.0`, durable application-to-jobs delivery, signed per-cell Inngest coordination, cell-owned payload retention, metadata-only controller receipts, the exclusive cron calendar and explicit local/native versus prepared/deployed boundaries. At that preceding checkpoint E03/E05/E06 remained partial; runtime supervision and external persistence are addressed by the later completion slice, while deployed isolation and coordinated recovery remain open.
- The preceding E01–E06 audit reconciliation recorded control API `1.8.0`, opt-in job scheduler pump/history, metadata-only project lifecycle, held recovery and prepared-only periodic backups. Its then-missing application-to-jobs integration is addressed by the later continuation below. Historical verification and Audit-R1–R4 regression criteria are retained in the [audit](docs/reviews/2026-11-12-e01-e06-audit.md#remediation-tranche--2026-11-12).

### Fixed

- Batched read-only inspection of inherited Windows private-state ACLs before skipping redundant per-file resets on populated local database trees. Exact canonical operator-only permissions are required; drift, links/hard links and escaped paths retain checked refusal/repair behavior. CLI deadlines were not raised. This startup correction was prompted by repeated native child-process timeouts; final regression evidence is recorded separately rather than treating the initial failing batch as green.
- Bundled the application backend's new `@godseye/contracts` workspace dependency into the compiled Node.js template. Actual compiled-backend restart and independent built-SDK consumer checks passed after correcting the unresolved-workspace regression.
- Kept offline owner recovery and private access CLI administration independent of unrelated Inngest runtime JSON. Malformed cell configuration still refuses server startup without disabling the separately guarded administrative/recovery path.
- Refused changed job definitions while any run remains nonterminal, preserving the effect policy of unknown protected work; identical registration remains idempotent and terminal reconciliation permits later edits.
- Bounded outbox send/probe waits and pump abort handling, retained uncertainty after timeout, ignored late completion and limited active calls by environment/destination until the real provider promise settles. Busy scopes cannot starve another destination's pending batch.
- Rechecked heavy-task capacity atomically during approval renewal without duplicating physical reservations; a full queue rolls back approval, receipt, audit and run changes.
- Corrected Jenkins archiving to retain `artifacts/playwright-results/**` before workspace cleanup. The four fixes passed all 16 new regression scenarios, the full 1,146/1,146 unit/integration suite across 93 files (1,033.11 seconds), 41/41 browser journeys (315.46236 seconds), five selected mutation experiments and independent source review. Lint (471 files), types, OpenAPI `1.8.0`, canonical build and built-API smoke passed; Bun audit found no vulnerabilities across 325 checked packages. Exact proof and scanner limitations are retained in the audit. These local checks do not qualify Jenkins or the dedicated server.

### Added

- Added the local E06 application-event bridge: trusted publication and custom POST `emitEvent` share the application transaction, pending intent survives SSE pruning/restart, and bounded dispatch acknowledges only after a durable Foundation receipt. Same-domain identity survives fresh transport redrive, prolonged HOLD and lost acknowledgements. Full payloads remain cell-owned, with hash/lease-checked loading under the execution deadline and settlement-gated retention; shared controller receipts contain metadata only. Protected/unknown and cancelled uncertain effects retain history rather than allowing blind replay or cleanup.
- Added signed `inngest` 4.26.2 SDK workers per project/environment, real local engine 1.52.0 integration, exclusive Inngest cron binding, owner `local_inngest` configuration state and control API `1.9.0`. Added the checksum-pinned Windows x64 local installer, explicit independent `apps/jobs-local --demo` launcher, opt-in `GODSEYE_INNGEST_CELLS` connection to existing owner project/backend settings and the same dashboard job journal, and prepared-only per-cell Compose compiler with independent workflow PostgreSQL/Redis, authority paths, desired networks and resource limits. No Docker service, cloud deployment or dedicated server is configured by these tools; trusted handlers still execute through Foundation, and deployed application-worker isolation remains open. See [application jobs](docs/development/application-jobs.md).
- Kept dependency overrides scoped to `inngest>zod` 4.6.7, `rimraf>glob` 14.0.6 and `glob>minimatch` 11.0.8 after the new SDK dependency audit. SDK licensing is Apache-2.0; the pinned Inngest server has SSPL terms and a three-year future Apache grant. These are separate licenses and versioned components.
- Verified the final local continuation with 1,191 passing default unit/integration cases (two opt-in native cases disabled), including all 45 new ordinary scenarios; two separately executed native Inngest cases; 41 browser journeys; six selected mutation kills; independent source/security review; lint/types/OpenAPI `1.9.0`; canonical build and built-API smoke. Dependency audit found zero vulnerabilities across 495 packages. The [final evidence table](tests/STRATEGY.md#final-frozen-local-evidence) preserves exact timings, failed initial runs, corrections and scanner limits. This does not complete E06/V1 or qualify the dedicated server.

- Added local project lifecycle (E03.S01): owner suspend/resume, deterministic control-metadata export with SHA-256 digest, quarantine after an export of the current revision (seven-day retention), release, and purge gated by a typed slug, elapsed retention and no recorded physical resource. Quarantined projects refuse edits; refused purges are audited. Control API `1.8.0` (`/projects/:id/lifecycle`, `/projects/:id/exports`), migration `0015_project_lifecycle.sql` and the project detail panel. Physical stop of services, application data export and provider-driven release of allocations remain unqualified. See [ADR-012](docs/adr/ADR-012-project-lifecycle-and-staged-deletion.md) and [project lifecycle](docs/development/project-lifecycle.md). Verified: 15/15 lifecycle API cases and 3/3 browser journeys; the full unit/integration run had 1128 passing cases and two child-process timeouts that passed when rerun alone (10/10).

- Extended the local E05 delivery stage with a serialized per-environment migration lane (declared `none`/`compatible`/`reversible`/`destructive` classes, exact owner approval hash for destructive releases, fenced lock that stays `uncertain` until reconciliation, rollback exclusion after non-backward-compatible releases), scanner evidence with a policy threshold (unclassified findings always block) and per-run local usage (migration `0012`). Verified 2026-11-12: 114 + 168 delivery unit/integration cases, 5/5 delivery browser journeys, 16/16 selected delivery mutations killed (three new: unclassified findings, threshold boundary, destructive approval hash), lint (462 files), types and OpenAPI consistency. Remote GitHub/Jenkins/registry/Coolify/DNS-TLS qualification remains open.
- Added the local E06 durable-job stage: per-cell job definitions (cron/event/manual), a scheduler on the existing FoundationEngine `job.operation` command with a `local.jobs` adapter, bounded concurrency/retries/timeouts, fenced cancellation, and a transactional outbox with effect keys, deduplication and owner reconciliation. Protected effects are never retried blindly (`unknown` → `reconciling`). Recovery-held, suspended or expired cells block scheduling and dispatch; outbox rows become `held`. The engine is `unconfigured` by default and reports `local_fixture` only when handlers are injected. Control API `1.7.0` (`/jobs`), migration `0009_jobs.sql`, the `/jobs` owner console page and ADR-011. See [application jobs](docs/development/application-jobs.md). No real Inngest/Redis, ingress authentication or worker registration is qualified. The server pump starts only with `GODSEYE_JOBS_LOCAL_FIXTURES=enabled`; default startup remains unconfigured.
- Verified: full unit/integration suite 77 files passed (1006 passed, 11 skipped Vitest cases; 1403.68 seconds), including 45 new jobs cases (engine, faults T18, outbox T19, isolation T20, HTTP), and 35/35 browser journeys (5.8 minutes, including four jobs journeys). Lint (411 files), types and generated OpenAPI `1.7.0` consistency passed. Follow-up 2026-11-12: a curated jobs mutation suite (`bun run test:mutation:jobs`, five behavioral mutants: protected timeout, outbox redelivery without deduplication, conflicting effect-key payload, recovery-hold parking, fenced worker outbox intent) killed all five with a new regression case for stale-lease outbox intent (59 jobs cases, 4/4 jobs browser journeys). Source review and traceability links were not run for E06.
- Added the local E04 application backend with an independent cell-bound store/listener, Better Auth application users, exact origin/cookie scope, optional configured PKCE OAuth and lifecycle/recovery-HOLD enforcement.
- Added private resumable file uploads with finite quota reservations, integrity/revision/idempotency gates, scoped pagination, authenticated expiring download grants, streaming/range reads and visible tombstones/cleanup.
- Added durable per-user domain-event SSE with signed cell/user cursors, bounded retention/connections, revocation and explicit refetch on gaps; trusted publication remains a private runtime method.
- Added the separate `@godseye/sdk` authentication/file/event/typed-route client, standalone browser bundle/declarations and explicit `backend:dev --standalone` template. No Supabase Cloud runtime path or owner/control code is included in the SDK artifact.
- Added private file/auth/config export/import into a separate empty recovery-held environment, preserving source data and refusing activation; sessions and provider access values are not restored. Cross-service/off-host recovery remains unqualified.
- Added owner project backend configuration through strict control API `1.6.0`, independently versioned from application API `1.0.0`. Saving desired settings does not start a hosted runtime. See [application backend operations](docs/development/application-backend.md).
- Verified 31/31 full browser journeys in 181.393319 seconds (JUnit), thirteen selected M74–M86 mutation kills in 257.091 seconds with green baseline/restored checks and unchanged original sources, frozen source reviews, canonical console/API/SDK/template builds and actual compiled-template HTTP/restart plus SDK-consumer checks. Lint (381 files), types, control OpenAPI `1.6.0` and 62/62 local trace links passed. Final combined unit/integration verification passed 972/972 cases across 72 files in 751.83 seconds (Vitest; 752.705 seconds for the whole command).

- Added local E05 policy/source/build/release/preview management through the existing FoundationEngine and the `/pipelines` owner console, with strict owner API `1.5.0` contracts/client.
- Added exact expiring standing delivery policy, independently verified GitHub App source protocol, immutable artifact/check/scan/provenance evidence, serialized release lanes and current-source-authorized retained-image rollback.
- Added bounded synthetic-only same-repository PR previews and protective TTL/verified-close stop/unpublish, preserving persistent data and uncertain reservations. Default source/executor remain unconfigured.
- Added `bun run test:delivery:lab` for twelve actual trusted managed-provider fixture checks (focused run: 4.21 seconds), also included in default Vitest. The combined run passed 851/851 unit/integration cases across 58 files in 569.99 seconds wall time and 28/28 browser journeys in 163.404282 seconds (JUnit), including four delivery journeys. Static checks (320 linted files, types and API `1.5.0` consistency), build/smoke and frozen backend/UI source reviews passed. The narrow responsive-CSS follow-up passed four delivery browser journeys in 58.082768 seconds with refreshed desktop/mobile visual checks; all thirteen selected delivery mutations were killed with green baseline/restored checks and unchanged original sources. Final build/smoke passed after the stylesheet change. No remote GitHub/Jenkins/Coolify/guest/registry/domain-TLS qualification or full E05 completion is claimed. See [application delivery](docs/development/application-delivery.md).

- Added passkey-only owner access, key/session management and explicit local enrollment and recovery procedures.
- Added durable execution foundations with exact approvals, scoped grants, fencing, budget reservations and evidence-based reconciliation.
- Added retained effect evidence, checksummed control migrations and independently anchored audit-export verification.
- Added a versioned control API, generated OpenAPI contract and internal typed owner client.
- Added metadata-only service identities/slots, purpose- and cell-bound private broker access, and a limited OpenBao KV v2 adapter.
- Added offline private provider-authority installation/renewal, material staging and service-proof handoff commands, plus the checksum-verified OpenBao laboratory installer.
- Added exact FoundationEngine task checks before/after material reads and qualified static-transition/reconciliation gates; local startup admits no target transition adapter.
- Added a pinned, dedicated rootless gVisor OCI laboratory for selected non-root, filesystem, temporary-storage and network-none checks, without a system installation.
- Added desired/observed infrastructure inventory, native local-controller metadata, strict immutable application preparation and hierarchical capacity/dual-stack reservations.
- Added FoundationEngine-backed cell admission, exact provider mappings, stopped-container inspection before start, protective quarantine and uncertainty-preserving reconciliation.
- Added a bounded Docker Engine transport with private quota/firewall/runtime/artifact helper contracts, control API `1.2.0` and the `/infrastructure` owner workflow. Default startup has no qualified execution provider.
- Added revision/idempotency-protected project/environment metadata management and named bounded persistent preview registration.
- Added immutable independent PostgreSQL 18 cell profiles with separate data/WAL, application/workflow databases and scoped role/bootstrap/inspection policy.
- Added exact prepare/admit database lifecycle through the existing FoundationEngine, with capacity reservations, durable effects, fencing and uncertainty-preserving reconciliation; default execution remains unconfigured.
- Added a project-local PostgreSQL 18.6 installer verified against signed Ubuntu metadata/package hashes and a separate three-cluster native laboratory. See [project/database operations](docs/development/project-databases.md).
- Added exact physical full/differential backup, archive-check and new-environment restore preparations through the existing FoundationEngine, with bounded repository/staging/headroom reservations and durable uncertainty.
- Added a concrete private pgBackRest protocol, encrypted repository material delivery, immutable chain/manifest/WAL evidence and a server-owned recovery hold; default execution remains unconfigured and activation blocked.
- Added signed PGDG pgBackRest 2.60.0 extraction and an explicit eleven-case actual PostgreSQL/pgBackRest recovery laboratory. Its local run passed in 49.52 seconds; off-host durability, containment, quotas and production recovery objectives remain unqualified. See [held recovery](docs/development/postgresql-recovery.md).

### Changed

- Replaced pnpm with pinned Bun 1.4.4 workspace/package management and a frozen `bun.lock`; retained Node.js 24 as the application/test runtime.
- Required owner authentication for private console/control routes; first use now requires `bun run owner:setup` and a human passkey ceremony. See [owner access](docs/development/owner-access.md).
- Required idempotency keys for repository updates and returned 422 for schema-invalid input while retaining 400 for malformed JSON.
- Advanced the generated owner control contract through `1.3.0` project/environment/database operations to `1.4.0` recovery preparation, admission, archive freshness and blocked-activation assessment DTOs/routes.
- Advanced the owner control contract to `1.5.0` for delivery policy, synchronization, preparation/admission, preview cleanup and metadata history; the hosted-application SDK is a separate E04 package.

### Security

- Protected local identity/database state with private OS permissions, unsafe-path rejection and exclusive controller/recovery locking.
- Recorded authentication changes in a durable audit outbox and withheld raw session values from browser JSON responses.
- Kept broker values/proofs out of owner HTTP responses and recorded uncertain provider/rotation outcomes without claiming old upstream access was revoked.
- Bound infrastructure execution to fresh exact target proofs and immutable preparation approval, and kept reservations/protective stops pending while a dispatched effect may still complete.
- Distinguished stopped Docker configuration from running assigned addresses; effective runtime, ports, mounts and ownership are checked before verified readiness.
- Required PostgreSQL SCRAM/private HBA, CA-chain/hostname-verified TLS, existing/default/column ACL inspection, least-privilege runtime identities and metadata-only owner responses. The native laboratory passed ten checks; production containment, hard quotas, physical backup/PITR and rotation remain unqualified.
- Preserved physical allocation identity during preparation renewal, separated cancelled-operation generations from verified physical scope, and reserved aggregate per-backend temporary disk with parallel workers disabled. Expired previews cannot provision/resume; protective suspension remains allowed.
- Blocked ordinary runtime/database/grant/broker/tool paths for held recovery environments. Physical clones retain source system/catalog identity, use a new allocation/data/WAL/network, and replace all inherited configuration/HBA/TLS/hooks before first startup.
- Kept read-only recovery reconciliation separate from revoked mutation authority, retained at least two full generations and dependent chains, disabled automatic expiration and kept scheduling prepared-only. Complete business-effect history, real producer fencing and coordinated hosted file/auth/config recovery remain unqualified; E04 adds a separate local held application recovery set.

The earlier local implementation passed 215 unit/integration cases and 16/16 browser cases in 53.8 seconds. The preceding E02.S03 combined check passed 325/325 cases across thirty files in 244.70 seconds, together with build/smoke and all thirty-one selected mutation experiments. Source review passed after four defects were fixed and independently reverified; the French UI-copy delta also passed scoped review. Its browser run passed 18/18 journeys in 73.155046 seconds (JUnit); the explicit gVisor laboratory alias passed 4/4 bounded checks in 17.027 seconds (17.26 seconds total), following its earlier 14.65-second run. All 26 local traceability criteria passed.

Final E03 verification passed 421/421 unit/integration cases across 37 files in 676.45 seconds using `bun run test --maxWorkers=1`, with lint (238 files), type checking and generated API `1.3.0` consistency checked separately. Final build/smoke and 21/21 browser journeys passed; browser JUnit duration was 112.584583 seconds after fixing missing repository-association confirmation without weakening the existing journey. The native PostgreSQL lab passed 10/10 in 15.08 seconds. All 47 selected mutation experiments were killed after strengthening the public 409 assertion for the initially surviving M40; baseline/restored checks passed and original sources were unchanged. Fresh backend, UI and final feedback reviews passed. See [verification history](tests/STRATEGY.md) for retained timeout/flakiness/retest evidence. These results do not qualify dedicated-server installation, private remote admission, Docker firewall/persistent-quota enforcement, real target credential transition/revocation, Jenkins runtime or protected off-host storage.

Those aggregate results precede the recovery continuation. Its native recovery coordinator recheck passed 11/11 in 49.52 seconds (initial run: 40.45 seconds), and three early recovery browser journeys passed in 54.8 seconds before the held-selector refinement. Independent backend/UI reviews passed and 61 selected mutations were killed, with two affected post-fix cases rechecked separately. The first full unit/browser runs passed 595/596 and 23/24; a lease-error classification fix and an updated obsolete feature-placeholder assertion are recorded in [verification history](tests/STRATEGY.md). The final run passed 596/596 unit/integration cases across 45 files in 408.36 seconds with `bun run test` (default two workers), 24/24 browser journeys in 140.767398 seconds (JUnit), lint on 274 files, types, generated API `1.4.0` consistency and final build/smoke after the lease-order fix. Complete D08 activation qualification is not inferred.

### Autonomous-runtime source and native checkpoint

- Implemented owner-HTTP-independent PostgreSQL-journal job supervision, adapter/environment consumer partitioning, bounded scoped IPC and first-party application subprocesses without owner database/provider authority. Read-only protected-effect probes retrieve scoped payloads without granting ordinary execution or outbox writes; authority is rechecked after awaited lifecycle work.
- Added an independent trusted platform engine, signed live-catalog reconciliation, explicit external workflow PostgreSQL/Redis requirements and supported persistent local service start/stop. Private bindings select an explicit control journal; current PGlite data is retained and never migrated implicitly. Prepared Compose now separates bootstrap administration from a non-superuser workflow role, mounts the PGDATA parent explicitly and uses Redis AOF `appendfsync always`.
- Corrected actual Inngest cron identity handling for canonical RFC3339 IDs while retaining bounded legacy opaque IDs and rejecting malformed/control-character identities. The real signed live-cron case now fires, pauses, changes and resumes without worker restart. SDK registration acceptance alone was insufficient proof; the earlier failed native run is retained.
- Corrected service cleanup to visit independently owned resources after a refusal, and replaced truncating ownership-state writes with private staged/fsynced atomic replacement. Eight helper regressions and eleven independent failure probes pass. Native hard-kill checks preserve protected uncertainty and same-source restart, release eleven owned listeners and leave an unrelated listener intact.
- Current source/native evidence is recorded in [the completion checkpoint](tests/STRATEGY.md#autonomous-workers-and-external-persistence--final-local-evidence). Final gates pass: 1,225 default cases, eleven separately executed opt-in native cases, eight Python helper regressions, seven curated mutation kills, 527-file lint/types/contracts, zero dependency vulnerabilities, frozen source review, canonical build and built smoke. Existing browser results remain historical because no UI changed and no browser suite was rerun. No dedicated-server, deployed containment, coordinated recovery or whole V1 acceptance is claimed.
