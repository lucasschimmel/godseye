# God's Eye dedicated-server audit — 2026-12-05

## Boards follow-up — 2026-12-14

| Sector | 5 Dec | 14 Dec | Evidence and remaining work |
|---|---|---|---|
| Excalidraw Boards | 55% | **90%** | On `v0.12.0` (`882f467`), private WireGuard login passed and public IPv4/IPv6 returned HTTPS 404. P21 passed 17/17 and hosted Playwright passed 1/1. Two sessions verified concurrent edits, reload, viewer restrictions and live revocation. Restart and isolated local restore preserved the board, PNG and permissions. The first scheduled dump and an off-site restore remain pending. B2 rejected pgBackRest and restic could not read its repository. [Execution ledger, entry 043](../operations/dedicated-server-execution.md#entry-043--2026-12-14--boards-private-deployment-and-two-account-acceptance-90) |

## Original snapshot — 2026-12-05

**Operational readiness: 57%.** Proxmox, the private console and the platform's Jenkins pipeline are operating. A disposable development cell reached `ready` during the audit. Full delivery of a real private project remains unverified. Hermes and Boards still require hosted activation, and public HTTPS is available over IPv4 only.

**Immediate priority: off-site recovery is degraded.** PostgreSQL last archived a WAL segment successfully on **22 November at 04:33 CET**. Backblaze rejected later archive requests with `Transaction cap exceeded`. The host's restic jobs also failed. All three VMs had local backups dated 5 December.

The audit used read-only inspection over WireGuard, selected metadata from PostgreSQL and Jenkins, DNS and HTTPS probes, and GitHub release and workflow history. The live observations were made on 5 December around 21:30 CET. The Boards service suite was rerun locally. Each percentage estimates operational readiness for its sector from implementation, deployment and end-to-end evidence. The overall figure is the rounded, unweighted mean of the eleven sector scores.

## Dedicated server and console · 85%

Proxmox and the `pro`, `games` and `work` guests were running. The ZFS mirror was `ONLINE`, with 9% allocated and no known data errors. The host had about 31 GiB of RAM available. One NVMe drive reported **101% endurance used** and a SMART critical-warning flag, with zero recorded media errors.

The private console answered over WireGuard. The API reported `mode: server` and `serverConnected: true`. The deployment checkout was `main` at `6877d4b`, the Release 5.1 merge. Remaining work includes the NVMe replacement decision and a guarded full-host reboot and recovery exercise. [Release 5.1](https://github.com/lucasschimmel/godseye/pull/80) · [Host operations](../operations/host-operations.md)

## Project delivery · 55%

The second disposable development cell reached `ready` at 21:29 CET. Its `runsc` container had a read-only root and an IPv4 and IPv6 address on its network. Its independent PostgreSQL 18 instance was active. The first disposable attempt remained in `preparing` with `CAPACITY_EXCEEDED`. A November fixture had already verified Jenkins-to-Zot image-digest validation, HTTPS preview serving and cleanup at expiry.

Melvyn remains a draft with its private repository associated and the GitHub App installed. The controller had zero delivery policies, runs or previews. The only persisted GitHub delivery was marked `ignored`. Qualification still requires a real push or pull request through the GitHub App, private checkout, image build and verification, publication, database migration and rollback.

The live API reported `1.23.0`, while the tracked `main` checkout declares `1.22.0`. Migrations `0028` and `0029` were already applied on the dedicated instance. The two recovery PRs were still open drafts. The release tree needs to account for the components and schema already running on the server before another clean deployment can be considered reproducible. [Cell provisioning PR](https://github.com/lucasschimmel/godseye/pull/74) · [Preview and registry PR](https://github.com/lucasschimmel/godseye/pull/75)

## Jenkins and CI jobs · 95%

`godseye-platform` #36 was triggered by an SCM change on `main` and validated `6877d4b` with **2,316 tests passed, zero failed and 34 skipped**. Candidate #19 and the last five nightly runs inspected also succeeded. Jenkins uses zero controller executors. The same-day owner session showed the two agents, `godseye-work` and `godseye-delivery-build`, online. The registry and preview fixture jobs succeeded. The production `godseye-app-build` job had no recorded build, so the real project path remains open. [Release verification](https://github.com/lucasschimmel/godseye/pull/80) · [Execution ledger](../operations/dedicated-server-execution.md)

## Application jobs and Inngest · 35%

Scheduling, the outbox and recovery are implemented with laboratory evidence. `godseye-jobs` was disabled on the dedicated server. The control database contained two definitions, zero worker bindings and zero job runs. The next acceptance case is a periodic job in a live cell with observed execution and recovery after interruption. [Application jobs](../development/application-jobs.md)

## Hermes and coding agents · 25%

The interface, profiles, chat and task-scoped permissions are implemented. The dedicated instance had no active Hermes service, no Hermes binding loaded by the control API, and zero profile or conversation records. Codex and Claude Code runner trials used a fixture model. Remaining proof includes a real model call under least-privilege permissions and a budget, followed by task completion while the owner's workstation is off. [Hermes](../development/hermes.md) · [Coding runner evidence](../operations/evidence/work-vm-coding.md)

## Excalidraw Boards · 55%

Boards has accounts, multiple boards per user, autosave and owner, editor and viewer roles. The focused service suite passed **13 of 13** locally. The dedicated server had no hosted Boards build or active service, and HTTPS negotiation for the probed `boards` hostname failed. Hosted readiness requires persistent storage, TLS, a signup policy and a live sign-in and sharing check. Live co-editing is outside the current implementation. [Boards guide](../development/boards.md) · [Boards PR](https://github.com/lucasschimmel/godseye/pull/69)

## Accounts and permissions · 75%

The private console had one owner and one registered passkey. An unauthenticated project request returned HTTP 401. Sensitive commands use fresh passkey confirmation. OpenBao was active and unsealed. The named Proxmox owner account had TOTP. Application user accounts and Boards accounts have separate identity boundaries. Remaining work includes recovery passkey redundancy and testing scoped service identities with a real project. [Owner access](../development/owner-access.md) · [Service access](../development/service-access.md)

*Update 2026-12-10, implemented, not yet deployed:* console accounts beyond the owner. Administrators and members are invited with a one-time passkey activation link, members only reach the projects granted to them (read or edit), and the owner and administrators manage accounts from _Réglages › Comptes et accès_ and each project's _Accès_ tab. Score unchanged until the release runs on the dedicated server with a second real account signed in. [ADR-029](../adr/ADR-029-console-accounts-and-roles.md)

## IPv6 · 45%

IPv6 outbound HTTPS was verified on the host and the professional VM. The new disposable cell had an IPv6 address on its Docker network. Public edge health returned HTTP 200 over IPv4. The public edge hostname had no AAAA record, and direct IPv6 HTTPS to the professional guest failed. Caddy's IPv6 listener, firewall, TLS and external reachability need a passing check before AAAA publication. The target retains IPv4 compatibility. [Networking contract](../spec/networking.md)

*Update 2026-12-10, about 90%:* the IPv6 listener, host forward, TLS and an external IPv6 client check pass, with the closed-port matrix unchanged. AAAA records for `godseye` and `*.godseye` are published and verified by name; the A records remain. Still open: external IPv6 monitoring, the first certificate issued over IPv6, WireGuard endpoints on IPv6. [Entry 038](../operations/dedicated-server-execution.md)

## Backups and recovery · 35%

Proxmox listed three local archives per VM, with the most recent set from 5 December. The host configuration backup and OpenBao raft snapshot also succeeded that morning. The host's last recorded successful restic copy was dated 22 November. The most recent configuration and VM off-site backup units both failed.

The control PostgreSQL cluster had **119 WAL files waiting to archive** and **1.9 GiB** in `pg_wal`. Its nightly pgBackRest job timed out waiting for a WAL segment, and PostgreSQL's archive-push logs recorded Backblaze's transaction-cap error. The audit established that provider error for PostgreSQL. The cause of the restic failure remains to be confirmed. Restore confidence requires fresh successful off-site copies, a draining WAL queue and a tested restore from Backblaze. [Recovery history](../operations/dedicated-server-execution.md) · [PostgreSQL recovery](../development/postgresql-recovery.md)

## Monitoring and alerts · 65%

The external GitHub observer is running again. Its latest inspected run passed edge, TLS and public IPv4 exposure checks, including the private console address. Jenkins failure incidents open and clear in God’s Eye. The platform had zero notification channels configured. The host health file reported `ok` even with stale and failing off-site copies. Remaining proof includes alert delivery outside the dedicated server, detection of stale backups and a 72-hour soak on a stable configuration. [External observer run](https://github.com/lucasschimmel/godseye/actions/runs/47523074827)

## Games · 55%

Luanti was running in the games VM with UDP bound on its private interface. External playability and the deployment of another game or bot with an allocated port remain unverified. [Dedicated-server specification](../spec/dedicated-server.md)

## Priorities

1. Restore WAL archiving and off-site copies, verify the local backups, exercise an off-site restoration and send a test alert outside the server. Schedule the worn NVMe's replacement assessment in parallel.
2. Reconcile the live API, migrations and deployment helpers with the release tree. Reproduce the dedicated deployment from Git before treating the recovered paths as a stable baseline.
3. Qualify one real private project from push to running service, including PostgreSQL, migrations, an application job and a verified rollback.
4. Qualify Hermes with a real model, host Boards with persistent storage, and validate external IPv6 HTTPS before publishing AAAA records.
