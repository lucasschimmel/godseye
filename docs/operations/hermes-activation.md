# Hermes activation on the dedicated server (milestone M0) and inventory collectors (M1)

Status: **prepared, not executed.** The scripts below exist in the repository; none has been run on
the server yet. Each run must be recorded as a new entry in
[dedicated-server-execution.md](dedicated-server-execution.md). Design: plan section 10 of
[hermes-agent-platform.md](../plan/hermes-agent-platform.md).

| Script (in `infra/dedicated-server/`) | Who | What |
|---|---|---|
| `p19-activate-hermes.sh [--check] [--enable-tools\|--disable-tools]` | root on `godseye-pro` | Idempotent activation (steps below). `--check` changes nothing. |
| `p19-hermes-binding-write.sh --project … --environment … --role … [--provider …]` | **owner**, `ssh -t` | Writes `bindings/hermes` (OpenAI) or `bindings/hermes-<provider>` into OpenBao from two masked prompts. |
| `p19-hermes-admin-session.sh [--enable-tools]` | **owner**, `ssh -t` | One admin token for the activation with `--refresh-policy` and any provider bindings, revoked at the end (section 2.1). |
| `p13-openbao-recover-admin.sh --then-hermes [--enable-tools]` | **owner**, `ssh -t` | Same session when no admin token exists: generates one from two unseal shares (section 2.1). |
| `p19-install-inventory-collectors.sh dpkg\|platform [--check]` | root on each machine | Installs the read-only inventory collectors and their daily timers. |
| `bin/godseye-inventory-submit FILE…` | **owner**, workstation | Posts collected inventory documents to `POST /security/inventory`. |

## 1. Prerequisites

1. **The release is on `main` and deployed from `main`.** `p19-activate-hermes.sh` refuses to run
   unless `GODSEYE_DEPLOY_REF` is `main` (the default), `/opt/godseye` is on branch `main`, its
   `HEAD` equals `origin/main` and no tracked file is modified. Deploy first:
   `GODSEYE_DEPLOY_REF=main bash p07-deploy-platform.sh`. Production is never activated from
   `develop` or a feature branch.
2. **Migrations `0031_security_knowledge` and `0032_watches`** are applied by that deploy (the
   control API migrates at start). Check the control API journal for a clean start before going on.
3. **OpenBao is unsealed** (`openbao-custody.md`). The activation exits with a refusal while sealed.
4. **Egress for the installers.** `runsc:install`, `hermes:install`, `hermes:runtime:install` and
   `hermes:tools:install` download pinned artifacts (GitHub releases, the Alpine CDN, PyPI) and
   verify their digests. If the pro VM egress allowlist blocks them, the step fails with a named
   installer; open those hosts for the session only and close them afterwards.
5. **An OpenBao admin token** is needed when the renderer AppRole must be narrowed (step 5 below)
   and to write provider bindings (section 3.1). OpenBao 2.7 refuses `bao operator generate-root`
   without a token (HTTP 403, ledger entry 028), so with every admin token revoked use the admin
   session of section 2.1, which generates one from two unseal shares and revokes it at the end.

## 2. What `p19-activate-hermes.sh` does

Run `ssh -t godseye-pro sudo bash /opt/godseye/infra/dedicated-server/p19-activate-hermes.sh --check`
first, read the `PENDING` lines, then run it again without `--check`.

1. **Guard**: root, host name `godseye-pro` with `10.20.1.10`, main checkout (above).
2. **Installers as the service user** (`godseye`, through `systemd-run`, minimal environment):
   `runsc:install`, `hermes:install` (skipped when its status is `installed`),
   `hermes:runtime:install`, `hermes:tools:install` on the native Linux path (no WSL). Each
   installer verifies pinned digests and refuses partial state, so re-running is safe.
3. **Linger**: `loginctl enable-linger godseye`, then waits for `user@<uid>.service` (the delegated
   cgroup and user bus the tools worker needs). The uid is read from the system (994 expected).
4. **Units from templates**: `render-bindings.sh` into `/usr/local/libexec/godseye/`,
   `godseye-bindings-render.service`, `godseye-hermes-gateway-ready.service`,
   `godseye-hermes-tools-ready.service` and the drop-in
   `godseye-control-api.service.d/hermes-coding.conf`. `@@WORKSPACE@@` becomes `/opt/godseye`, the
   OpenBao address and CA are filled in, and the tools unit's `user@1000.service` /
   `/run/user/1000` are rewritten to the real service uid. A file is replaced only when its
   content differs; the three units are enabled at boot.
5. **Dedicated renderer AppRole**: the script logs in with `/etc/godseye/openbao-role-id` and
   `openbao-secret-id` and checks that the token carries exactly the policy
   `godseye-hermes-bindings-render` (read `bindings/hermes`, `bindings/hermes-<provider>` for
   anthropic, gemini, mistral and openrouter, and `bindings/coding`, plus their metadata;
   `templates/godseye-hermes-bindings-render.hcl`), with no default policy. Otherwise, or with
   `--refresh-policy` (needed once when the installed policy predates ADR-026), it
   asks for the admin token at a silent prompt, writes that policy, updates the AppRole
   `godseye-bindings-render` (TTL 5 min, bound to `127.0.0.1/32`), and replaces the credential
   files (a new secret-id only when the role-id changed or the login failed). The control API's
   AppRole (`/etc/godseye/openbao-approle.env`) is never read or reused. The older, broader policy
   `godseye-bindings-render` (`bindings/*`) is left in OpenBao unused; delete it later if wanted.
6. **Binding presence**: `bindings/hermes` (OpenAI) and each optional `bindings/hermes-<provider>`
   are checked through KV **metadata** with the renderer token; no value is ever read. When the
   OpenAI binding is absent the script prints the owner command of section 3; an absent other
   provider is reported as optional (only that provider stays unavailable). An HTTP 403 on a
   provider path means the renderer policy is outdated: rerun with `--refresh-policy`.
   The renderer writes `hermes-bindings.json` and `hermes-<provider>-bindings.json` side by side on
   tmpfs; the control API reads every file present next to `GODSEYE_HERMES_BINDINGS_FILE`.
7. **Tools opt-in**: `--enable-tools` writes `hermes-tools.conf` with
   `GODSEYE_HERMES_TOOLS_ENABLED=true`; `--disable-tools` removes it; otherwise unchanged.
8. **Restart and health**: restarts the renderer (when its files or credentials changed), the two
   readiness gates and the control API, polls `GET /api/v1/health` for 90 s and checks that the
   drop-in is loaded. An unready readiness gate degrades Hermes only; owner administration stays up.

### 2.1 Admin session: activation and bindings with one token

When no admin token exists (the usual case: every one is revoked after use), run:

```sh
ssh -t godseye-pro "sudo bash /opt/godseye/infra/dedicated-server/p13-openbao-recover-admin.sh --then-hermes [--enable-tools]"
```

It asks for two unseal shares at silent prompts, then:

1. keeps a root-only copy of the OpenBao data, enables the legacy `generate-root` endpoint on the
   loopback listener only, restarts and unseals OpenBao, generates a one-time-password protected root
   token and restores `openbao.hcl`;
2. hands that token to `p19-hermes-admin-session.sh`, which runs `p19-activate-hermes.sh
   --refresh-policy` (with `--enable-tools` / `--disable-tools` passed through), then asks which
   provider bindings to write (provider, project id, environment id, role; empty provider to
   finish) and calls `p19-hermes-binding-write.sh` for each, whose key prompt stays silent. When a
   binding was written it re-runs `p19-activate-hermes.sh --reload-bindings`, which always restarts
   the renderer, so the renderer and the control API pick it up. The token is revoked and checked at the end, even after a failure;
3. restarts OpenBao once more and unseals it with the same shares, so the running process no longer
   serves the legacy endpoint (checked), then forgets the shares.

The platform is unavailable during each OpenBao restart, normally under a minute each. With an admin
token already at hand, run `p19-hermes-admin-session.sh [--enable-tools]` directly instead: it asks
for the token at a silent prompt. Do not use `p13-openbao-owner-session.sh` for Hermes: it recreates
the older broad renderer AppRole.

## 3. Owner-only steps

### 3.1 Provider keys into OpenBao (masked input)

```sh
ssh -t godseye-pro sudo bash /opt/godseye/infra/dedicated-server/p19-hermes-binding-write.sh \
  --project <project uuid> --environment <environment uuid> --role operations \
  [--provider openai|anthropic|gemini|mistral|openrouter] [--platform] [--append]
```

`--provider` defaults to `openai` (path `bindings/hermes`); the others write
`bindings/hermes-<provider>` ([ADR-026](../adr/ADR-026-multi-provider-hermes.md)). Each document is
optional and independent. OpenRouter routes prompts to third parties: bind it only deliberately.
The admin session of section 2.1 runs this for you. Alone, it has two silent prompts: the admin
token, then the key. The key never appears in argv, the environment
of another process, history, logs or disk. A new document is created with check-and-set `0`; when
the provider's document already exists the script refuses unless `--append` is given, then adds the
entry under check-and-set on the version it read, refusing a second entry for the same project,
environment, role and scope. Existing entries are piped through `jq`, never held in a shell variable
or printed. The admin session always appends.

`--platform` marks the key for *Tous les projets* conversations
([ADR-028](../adr/ADR-028-hermes-conversations.md)): the project and environment you give become the
anchor that carries those conversations' plans, reservations and audit, and they run read-only.
A platform key never serves an environment conversation and an environment key never serves the
platform. API billing on the platform also needs a usage budget on the anchor project (*Usage →
Budgets*). A ChatGPT subscription needs its own sign-in for the platform scope. **Deploy the release
with control API 1.26.0 before writing a platform entry**: older APIs reject the unknown `scope`
field and stop serving that provider's bindings. Re-run `p19-activate-hermes.sh --reload-bindings` afterwards, then revoke
the admin token. Without `--reload-bindings` the renderer restarts only when its own files or
credentials changed, so a new binding stays unrendered (seen on 2026-12-09).

### 3.2 Model and price review

- A Hermes profile on API billing can only select a provider/model that has a reviewed, unexpired
  usage price; configuration and admission refuse others with `AGENT_MODEL_UNPRICED`, and the broker
  reserves from the price frozen at admission.
- **Apply the reviewed catalog once after deploy** (ADR-027): console *Usage → Catalogue tarifaire
  revu → Tarifs revus de cette version → Appliquer les tarifs revus*, or
  `POST /usage/prices/catalog {"revision": "catalog-2026-12-07"}`. It records 23 models (OpenAI,
  Anthropic, Gemini, Mistral, OpenRouter) read on the official pages on 2026-12-07, including the
  default `openai/gpt-6-luna`. Entries expire on 2027-03-07 (Gemini 3.8 Flash on 2027-01-01, when
  Google doubles its price); re-review and ship a new catalog revision before then.
- The coding broker catalog (`scripts/coding_guest_broker.py`) was re-reviewed on 2026-12-07 and is
  valid until 2027-03-07; outside that window the broker refuses metered coding calls.
- OpenAI agents can also run on a ChatGPT subscription instead of an API key; Anthropic only by API
  key. See [hermes-subscriptions.md](../development/hermes-subscriptions.md).
- Set the monthly budgets you want per agent before the first real call (owner decision 1 in the
  plan).

### 3.3 Work-VM coding gates

Coding runners stay `available: false` until both owner gates exist
([coding-runners.md](../development/coding-runners.md#qualification-gates-before-available-true)):

1. **`vm-egress-allowlist`**: the Proxmox firewall leaves only the broker endpoint reachable from
   `godseye-work`, observed from inside the VM. Advisory mirror hosts are allowed only for the
   mirror job.
2. **`owner-acceptance`**: an owner-signed `artifacts/work-vm/owner-acceptance.json`.

Then run the qualification on the work VM as the service user
(`python3 -I scripts/coding_sandbox_qualify.py /opt/godseye qualify codex claude-code`).

### 3.4 Discord channel and watches

1. Console > **Notifications**: create one channel of kind `discord` with an incoming webhook URL
   (`https://discord.com/api/webhooks/<id>/<token>`), then send the arrival test. The URL is sealed
   and never shown again.
2. Enable `godseye-jobs` (platform Inngest) if it is not active: `systemctl status godseye-jobs`.
3. Console > **Veilles**: enable the watches you want (Sentinelle first) with a small budget.

### 3.5 First real call and PC-off check (F22)

1. Console > **Agent Center**: the Hermes provider shows available for the bound scope.
2. Start one task with the smallest budget on a priced provider/model (default `openai/gpt-6-luna`);
   confirm the result and the usage ledger.
3. **F22**: start a task, shut the workstation down, and check later that the task completed on the
   server alone. Record both results in the execution ledger.

## 4. Inventory collectors (M1)

Owner decision 3 in the plan (allow a fixed read-only `dpkg-query` collector on the host and VMs)
must be taken before installing them.

| Machine | Command (root, from the staged `infra/dedicated-server`) | Output |
|---|---|---|
| Proxmox host, `godseye-pro`, `godseye-games`, `godseye-work` | `p19-install-inventory-collectors.sh dpkg` | `/var/lib/godseye-inventory/host-<hostname>.json` |
| `godseye-pro` | `p19-install-inventory-collectors.sh platform` | `/var/lib/godseye-inventory-platform/platform-godseye.json` |

- `godseye-inventory-dpkg` runs `dpkg-query` with one fixed format and keeps installed packages
  only. Components are **source** packages (`${source:Package}` / `${source:Version}`), because
  Debian and Ubuntu advisories are keyed by source package. Asset `host:<hostname>`, kind `host`,
  source `package-manager`, ecosystem `Debian` or `Ubuntu` from `/etc/os-release`, reference
  `<hostname> <ID> <VERSION_ID>`. Exposure is `private` unless
  `GODSEYE_INVENTORY_EXPOSURE=public` is given to the installer.
- `godseye-inventory-platform` reads `/opt/godseye/bun.lock` and the deployed commit through the
  standalone `godseye-inventory-lockfile.mjs` (no repository import at runtime; the control API
  re-validates). Start `godseye-inventory-platform.service` after each deploy as well.
- Units: `DynamicUser` (dpkg) or `godseye` (platform), `PrivateNetwork`, `ProtectSystem=strict`,
  `NoNewPrivileges`, `PrivateTmp`, no capabilities, writable state directory only. Timers run daily
  with `Persistent=true` and a randomized delay.

**Submitting is owner-run.** `POST /security/inventory` is an owner route and no service
credential exists for it, so the collectors only write files. From the workstation over WireGuard:

```sh
scp godseye-pro:/var/lib/godseye-inventory/host-godseye-pro.json .   # sudo cat if not readable
install -m 600 /dev/null ~/.config/godseye/owner-session.curl
# Put one line in that file (from a fresh console session, never in chat or the repository):
#   header = "Cookie: <owner session cookie name>=<value>"
GODSEYE_API_URL=https://<console host>/api/v1 \
GODSEYE_OWNER_SESSION_FILE=~/.config/godseye/owner-session.curl \
  infra/dedicated-server/bin/godseye-inventory-submit host-godseye-pro.json platform-godseye.json
```

The submitter validates the shape and the 256 KiB request limit locally, derives the idempotency
key from the document bytes and prints only the status, asset key and fixed error codes. Delete
the session file afterwards.

## 5. Build SBOM

`infra/jenkins/app-build/build-app.sh` now also writes `sbom.cdx.json` (CycloneDX of the built
image, from the same Trivy database as the scan) and `sbom.json` (`format`, `digest` of the SBOM
file, `imageDigest`, `databaseDigest`). `evidence.json` is unchanged because the controller
validates it strictly. The Jenkins job's `archiveArtifacts` (in `infra/jenkins/jenkins.yaml`) must
add `sbom.cdx.json,sbom.json` before the SBOM is retained.

## 6. Rollback

```sh
sudo rm -f /etc/systemd/system/godseye-control-api.service.d/hermes-coding.conf \
           /etc/systemd/system/godseye-control-api.service.d/hermes-tools.conf
sudo systemctl daemon-reload && sudo systemctl restart godseye-control-api
curl -fsS http://127.0.0.1:4301/api/v1/health
```

The control API then starts without the Hermes and coding bindings (providers unavailable, owner
administration unaffected). Optionally `systemctl disable --now godseye-bindings-render
godseye-hermes-gateway-ready godseye-hermes-tools-ready` (stopping the renderer removes the tmpfs
files) and `loginctl disable-linger godseye`. Installed Hermes artifacts under `/opt/godseye` are
inert without the drop-in. To remove a binding, delete `bindings/hermes` with an owner OpenBao
session and restart the renderer. Collectors: `systemctl disable --now
godseye-inventory-<kind>.timer` and remove the units and binaries.
