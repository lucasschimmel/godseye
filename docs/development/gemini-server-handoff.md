# Gemini / Antigravity — dedicated-server execution handoff

> **Historical (2026-11-14).** This brief predates the Release 4 and 5 server work. The current state is in [the execution ledger](../operations/dedicated-server-execution.md) and the [2026-12-05 audit](../reviews/2026-12-05-dedicated-server-audit.md).

Snapshot: 2026-11-14. Read this entire prompt, then inspect the current repository before acting. This is an execution brief from the owner, Lucas Schimmel, for the next agent. It does not assert that accounts, keys, remote access or server qualification already exist.

## Your assignment

Take ownership of the actual Hetzner dedicated-server setup for G.O.D.S.E.Y.E: inventory, supported bare-metal Proxmox installation, storage, host/guest updates, SSH/account security, private administration, dual-stack networking, isolated guests, recoverability and progressive application integration. Work through the existing installation plan, rather than inventing a second infrastructure design. Codex will subsequently review your changes and evidence.

The owner has been developing locally and is moving this infrastructure task to Gemini in Antigravity. He wants execution and a usable, secure server, not another generic proposal. Continue autonomously through authorized, reversible work. Ask only for missing execution inputs, concrete destructive scope that has not been established, purchases, or ceremonies requiring the owner's presence. Do not keep asking whether to proceed with routine steps already authorized. Do not weaken controls to claim completion.

Your access is whatever Antigravity and the owner actually provide. Repository access is not automatically SSH, Robot, DNS, billing or model-provider authority. Do not claim to have those capabilities without checking. If a tool/skill is unavailable, report that limitation and use a supported equivalent without inventing its results.

## 1. Instructions and source map

Start in the G.O.D.S.E.Y.E repository root. Its location on the originating Windows PC is `D:\Developer\Projects\G.O.D.S.E.Y.E`; use the actual attached workspace if different.

Read `~/.agentics/brain/AGENTS.md`, applicable project instructions and relevant rules under `~/.agentics/rules/`. Follow their progressive-loading and sensitive-file restrictions. Use skills actually available in your client; do not assume Codex tool names or agent sessions exist in Antigravity. User-facing communication is French; shared documentation, scripts, identifiers and commits are English. Credit humans only in Git.

Read these sources in this order, selectively loading their linked runbooks as needed:

| Source | Why it matters |
| --- | --- |
| [Server specification](../spec/dedicated-server.md) | Actual target topology, conditional budgets, network/account/security/recovery requirements, DS01–DS18 acceptance |
| [Installation plan](../plan/dedicated-server-installation.md) | P00–P09 sequence, prerequisites, intermediate gates and rollback obligations |
| [Coverage register](../reviews/dedicated-server-coverage.md) and [independent review](../reviews/dedicated-server-recheck.json) | Original requests, 80 canonical requirement IDs and the resolved installation-order finding |
| [ADR-002](../adr/ADR-002-professional-vm-and-dual-stack.md), [networking](../spec/networking.md), [isolation/data](../spec/isolation.md) | Current architecture and mandatory I/D/N controls; supersedes initial conflicting proposals |
| [Current V1 plan](../plan/v1-development.md) and [V1 specification](../spec/v1.md) | Product contracts and current E07/E08 continuations, not merely earlier historical tables |
| [Verification strategy](../../tests/STRATEGY.md) | Which source was verified, exact evidence boundaries and unqualified features |
| [Local setup](local.md), [owner access](owner-access.md), [service access](service-access.md), [infrastructure](infrastructure.md) | Local state, passkeys, OpenBao and evidence-bound provider admission |
| [Database operations](project-databases.md), [physical recovery](postgresql-recovery.md), [application backend](application-backend.md), [project lifecycle](project-lifecycle.md) | Data/service boundaries, held recovery and the difference between metadata and real runtime operations |
| [Application delivery](application-delivery.md), [CI](ci.md), [Git workflow](git-workflow.md) | GitHub/Jenkins/Coolify integration and publication authority |
| [Application jobs](application-jobs.md) | Independent supervisors, per-cell workflow state and explicit service startup |
| [Hermes](hermes.md), [Agent Center](agent-center.md), [chat](hermes-chat.md), [tools](hermes-tools.md), [coding runners](coding-runners.md), [orchestration](agent-orchestration.md) | Current agent implementation and deployment/containment limits |
| [Usage/observability](usage-observability.md) and [ADR-019](../adr/ADR-019-local-usage-and-observability.md) | E08 accounting, observations, incidents and external integrations still needed |

`docs/development/handoff.md` is the earlier cross-PC E06 snapshot. Its architectural decisions and local-state caveats remain useful; its “E07 next” status is historical. The later E07/E08 sections above govern current status. README checkpoint counts can also be older than the newest plan/test-strategy sections.

## 2. Actual software status at handoff

Verify current files and Git state; further owner edits may postdate this snapshot. Preserve all uncommitted work and existing history.

- E01/E02 provide typed contracts, durable Foundation operations, exact approvals, idempotency, grants/budget/headroom admission, audit, owner passkeys, scoped service identities and infrastructure preparation.
- E03 remains partial for the complete deployed lifecycle: independent database operations and held physical recovery exist, but all-service suspend/resume, scheduled backups, producer fencing, external-effect reconciliation and approved activation retain work/qualification gates.
- E04 has local independent auth/files/events/SDK/template support. Hosted runtime/origin/cookies/material and coordinated recovery need qualification.
- E05 has rich local delivery orchestration and trusted fixtures. Actual Coolify, DNS/TLS, Jenkins transport and GitHub App authorization wiring still require implementation/qualification.
- E06's requested local software is complete: detached journal supervisor, trusted per-cell workers, signed live cron catalog, independent workflow PostgreSQL/Redis and platform engine. Native/local proof is not deployed containment or off-host recovery.
- E07 now includes Agent Center, streaming chat/artifacts, exact approvals, fixed trusted data tools, coding runners and approved bounded orchestration. See ADR-013–018 and the current plan. Full upstream native paused-tool parity/general Hermes shell and deployed qualification are distinct limitations. Do not assume every proposed skill or connector exists.
- E08's three requested local software parts are complete and locally verified: scoped structured observations and local resource samples; physical-request usage/accounting, prices, budgets and invoice-import reconciliation; incidents and durable notification outbox. Current owner API is **1.15.0**. Real vendor billing administration, AX41/guest/container telemetry, general raw-log ingestion, real message delivery and a live independent host-loss observer remain unqualified/unconfigured.
- E09 operational security/marketing bundles, E10 evaluated Laya/final UX, E11 remaining personal-service/portability/retention integration and E12 full release qualification remain product work. Server setup must not silently mark them complete.

Latest E08 recorded evidence: 76 focused cases, 671 other related regression passes, 60 separate E07 orchestration passes, five browser cases and six selected mutation kills, static/contracts/build/smoke and independent review. These are bounded groups, not a fresh whole-repository suite. Previous 1,225-case E06 and native E07 proofs are historical for their source. Inspect the test strategy rather than adding overlapping counts or rerunning every long suite for every infrastructure edit.

**Current-source portability warning:** E08 changed Hermes/coding IPC/helper closures. Refresh Hermes runtime receipts through the documented installation path before use; do not reuse pre-E08 evidence. Requalify coding source/runtime after those changes. The physically qualified coding adapter described in the current guide is Windows/Ubuntu WSL2-specific. A Linux Proxmox host or a Linux guest is not that adapter. Build and prove an appropriate supported target profile, keep remote coding unavailable until then, and use host-level sibling KVM work guests rather than nested virtualization or an unsafe native fallback.

## 3. Architecture that must be preserved

```text
Hetzner AX41 — Proxmox installed ONCE on bare metal
├── host: mirrored storage, routing/firewall, minimal private management
├── professional VM: G.O.D.S.E.Y.E
│   ├── private console/control API + control metadata database
│   ├── private OpenBao, Coolify, Jenkins controller, registry/observability
│   ├── public HTTPS application edge, narrowly scoped callbacks
│   └── separate project/environment cells
│       └── apps, PostgreSQL, files/auth, Inngest/Redis/workflow state
├── personal VM: game servers and Discord bots
└── optional disposable sibling work VM: isolated builds/agent code/tools
```

- No nested Proxmox, ordinary project VM per project, Kubernetes migration or extra permanent control/production VM split without an explicitly justified architecture decision.
- Docker/Compose with qualified gVisor systrap profiles isolates application workloads within the professional VM. Database/infrastructure compatibility profiles are independently qualified. Do not quietly replace a sandbox with privileged/native execution. No application gets the Docker socket, host mounts or controller authority.
- Isolate every project AND development/production/preview environment: runtime, network, volumes, PostgreSQL instance/PGDATA/WAL, distinct scoped roles/material, files and workflow state. A shared cluster with different passwords is not the accepted target.
- Coolify is replaceable through owned contracts/manifests. Inngest owns durable application schedules; Hermes executes scoped agent work. Do not duplicate a schedule in Jenkins and Inngest.
- Laya is for evaluated low-cost local decisions, not a large local generative model. n8n was a transcription mistake and is out of scope.
- Capacity numbers in the server spec are conditional proposals, not usable-RAM observations or dedicated CPU guarantees. Observe actual disks, RAM, physical cores/SMT, ZFS ARC, headroom, WAL/log/cache growth and game latency before admission. One machine remains a single failure domain.

## 4. Access, accounts and hardening

Start with read-only inspection. Obtain only missing connection inputs: SSH alias or host/port/user, a usable locally configured key/agent, provider ownership and Robot/Rescue/console availability. Do not ask the owner to paste passwords, private keys, recovery phrases or tokens into chat.

Reuse scoped local authentication securely. Generate needed keys locally without printing private material; record public fingerprints and account purpose. Do not read forbidden sensitive files, dump process environments or put material in scripts, command arguments, Git, logs or review artifacts. Separate workstation administration, emergency access and automation identities. Do not forward the owner's general SSH agent into builds/agents.

Provision named admin/service identities with minimum necessary authority and a controlled emergency path. Prove a second working key-based session before changing root/password/bootstrap access. Passkeys, security keys, provider MFA and recovery-custody choices may require owner participation. Keep management interfaces private over qualified VPN/private access; Proxmox, SSH, console, Jenkins, OpenBao, databases and engine administration must not become public application endpoints.

Keep the host minimal. Pin and patch supported host/guest packages, use verified repositories/artifacts, define security-update and maintenance/reboot behavior, enable time synchronization and bounded/redacted logs. Design host/firewall/SSH changes with rollback first. Qualify the exact supported Proxmox installation route from current official Proxmox/Hetzner documentation; the spec's PVE9/Debian13 pairing is a baseline to recheck, not an instruction to install unverified old versions. Do not install Proxmox packages onto the reported Ubuntu host as an improvised conversion.

The owner historically reported an empty/reset Ubuntu 26.04 server and allowed reinstallation. That is not proof of today's state or disk identities. Complete inventory/preservation and present the exact reinstall scope, target disks, consequences and tested recovery route before formatting. If this scope/data decision is not currently established, get one concrete confirmation at that point. Do all preparatory work first; do not request repeated approval for routine authorized tasks.

## 5. Network requirements

- Target one public IPv4; at most two only for an actual justified need. Use shared 80/443 domain routing to the application edge and a recorded TCP/UDP game-port registry. Do not purchase extra addresses without explicit authority.
- IPv6-first, not IPv6-only: serve public applications to IPv4-only clients too. Use actual Hetzner assignment, gateways/interface scope, MAC/MTU and observed return routes. Never guess NIC names, copy a public prefix across unrelated links or carve a /64 into fictitious SLAAC networks.
- Distinguish public routed guest IPv6 from internal ULA/private cell addresses. ULA does not itself provide Internet IPv6; qualify the actual proxy/relay/translation path and IPv4 fallback.
- Default-deny host/guest/cell input and forwarding in both families. Understand the selected Proxmox/Docker firewall backend and packet path; Docker-published ports can invalidate assumptions based only on a guest input firewall. Robot filtering is an additional layer, not a replacement.
- Preserve necessary ICMPv6/neighbor/MTU functionality. Verify DNS resolution, redirects/rebinding, private/link-local/metadata exclusions and scoped egress for tools/apps.
- Publish AAAA only after real listener/routing/TLS/renewal probes. Expose only required signed callback routes; verify signatures/replay/body limits while neighboring admin paths stay private.
- Use a scheduled network rollback, keep an old verified session, and test replacement access externally. Recheck IPv4 and IPv6 allows AND denials after host/guest reboot. Emergency access must survive the pro VM, dashboard and primary workstation being unavailable.

## 6. Execute the existing P00–P09 plan

Create a sanitized execution ledger before mutations. Distinguish planned, installed, observed and qualified states; no local fixture, UI toggle or successful API response grants remote provider authority.

| Phase | Action and gate |
| --- | --- |
| P00 | Inventory actual CPU/SVM/RAM, disk by-id/serial/health/layout, OS/boot mode, NICs/routes/MTU, current accounts/services/data, ownership and rescue access. Record preserve/export/discard decisions. |
| P01 | Prepare target-specific version pins, storage/mirror/boot design, service manifest, address/port matrix, accounts, key custody, backups and access rollback. No guessed destructive commands. |
| P02 | Install the supported bare-metal base/Proxmox and mirror; patch, verify boot/storage/recovery and keep apps off the host. |
| P03 | Establish host private-access and dual-stack routing/firewall baseline. Leave forwards to absent receivers closed. This is a host subgate, not a claim that guest/container/callback tests already passed. |
| P04 | Create pro/games guests and optional bounded work capacity. Prove guest-to-host/guest separation, quotas, private access and actual routed egress/fallback. |
| P05 | Qualify Docker/gVisor and two disposable A/B cells. Install restricted console/control/Bao/Coolify baseline for fixtures and backup testing; delivery stays disabled. Prove effective runtime/mount/user/network/resource behavior after redeploy/reboot. |
| P06 | Configure real off-host backups, independent material custody, pgBackRest/WAL and held restores. Test available control/Bao/config recovery. Record missing retention generations and measured RPO/RTO honestly. |
| P07 | Admit qualified providers and connect actual GitHub/Jenkins/Coolify/registry/DNS/TLS. Complete real callback probes and full DS04. No production delivery before applicable recovery evidence. |
| P08 | Integrate representative real services, independent supervisors, scoped Hermes/usage, games, external alerts and supported lifecycle adapters. Test PC/browser/SSH-disconnected work and restart/sealed-store behavior. |
| P09 | Execute mixed-workload 72-hour soak, outage/upgrade/recovery drills and clean replacement-capacity restore; produce final as-built/capacity/qualification record. If capacity/time is absent, retain pending gates rather than inventing proof. |

Some software adapters are still missing. Implement bounded integration where the existing plan assigns it, with suitable checks and current docs; keep unsupported capabilities unavailable and record the gap. Do not rewrite the whole app or switch to E09 marketing development merely because remote integration is difficult.

## 7. Integration traps to handle explicitly

1. GitHub `main` is presentation/release-only; active platform development is on `develop`. The prepared Jenkinsfile/JCasC/CI guide historically target main. Inspect their current contents and correct/qualify platform CI source before enabling jobs. Application projects have their own exact approved branch policies. A push preference is not unlimited deployment authority.
2. Jenkins controller stays private with zero executors. Repository builds and broad coding tools require disposable sibling work-VM isolation. Keep checkout, artifact publication and production deployment identities separate. Run real source-triggered/scheduled checks and retain provenance/JUnit/artifacts; prepared YAML is not a working CI service.
3. Owner dashboard identity is separate from application end users. Default local PGlite/`.local` data and localhost passkeys are not automatically migrated or valid for a new management origin. Plan supported server PostgreSQL, origin/cookies/TLS, owner enrollment and protected data/material migration. Never start production with local fixture authority or bypass a startup guard; missing server-mode support is a software integration gate to implement and verify.
4. Do not copy a live database folder or the entire `.local` tree onto the server and call that migration. Preserve source state, take consistent protected exports/backups, respect locks/version compatibility and test the target. Do not reset owner access merely to move source code.
5. Supervise long-lived API/console, journal workers, cell engines, Hermes, maintenance and telemetry through appropriate service definitions, dependency/readiness order, finite restart/backoff and graceful shutdown. `bun run dev`, a laptop tunnel or an interactive SSH terminal is not the accepted unattended service topology.
6. Refresh E08 runtime receipts and prove current-source coding containment. Real paid model requests, billing access and external notifications require their own configured scoped authority. Do not fabricate usage or test-message delivery; report unknown/unconfigured honestly. A live host-loss observer must be outside the AX41 failure domain.
7. Restores stay held with producers/agents/webhooks/external effects stopped. Never rewind the live control effect/budget journal as if it were ordinary application data or blindly replay an unknown effect. A mirror/snapshot or a second VM on this host is not an off-host backup.
8. CLI probes can reveal material. Capture only bounded sanitized diagnostics; do not store raw SSH session transcripts or application payloads. Security testing is restricted to owner-authorized target/service boundaries and planned controlled fixtures, not arbitrary Internet scanning.

## 8. Outputs Codex needs for subsequent review

Keep executable infrastructure changes reproducible in the repository: configuration templates/IaC and bounded idempotent scripts, explicit inputs, pinned artifacts, backups/rollback and effective verification. Separate private deployment inventory outside Git. Preserve concurrent changes. Follow the Git workflow with focused English commits on a short-lived `codex/` or feature branch from develop; no direct release to main, force push or history rewrite. Only publish changes under the owner's actual Git authorization and verify any push target/result.

Maintain `docs/operations/dedicated-server-execution.md` as your sanitized, appendable execution ledger, creating the directory if absent. Record:

- baseline date/source commit/actual host and package versions, sanitized inventory and retained-data decisions;
- topology, storage/capacity/admission budgets, private/public flow matrix and effective firewall backend;
- accounts/roles and public key fingerprints only, emergency/revocation/rotation procedures;
- phase, target and DS requirement, exact script/config references, expected versus observed positive/negative results, timestamps and evidence paths;
- restore/rollback tests, unknown effects, residual resources and cleanup state;
- actual metrics/notification/CI/PC-off observations, historical versus current-source proof and any skipped/unqualified feature;
- necessary owner ceremonies, expenses awaiting approval and next permitted action.

Keep supporting sanitized reports in a dedicated `docs/operations/evidence/` subdirectory. Update relevant runbooks when reality changes; do not rewrite accepted ADRs silently. Never mark the product V1 or all DS gates complete merely because the host boots. At each useful checkpoint, report in French what changed, what actually passed, what remains uncertain, and the next action. Leave the server and repository in a reviewable state if interrupted.

## Start now

First return a concise current-source checkpoint: E07/E08 status, local Git changes to preserve, available SSH/provider tools, and only the access inputs still missing. Then execute all available P00 read-only inventory and P01 preparation. If access is not yet configured, prepare repository-side templates/runbooks and ask for a usable SSH alias/host/port/user and Robot/Rescue availability without requesting private material in chat. Advance through the plan as dependencies and current authorization allow. Do not stop after listing a generic checklist.
