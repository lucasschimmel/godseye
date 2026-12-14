# Boards hosting on the dedicated server

**Deployed privately on 14 December 2026** from `882f467`. Hosted checks and local recovery passed.
Off-site recovery remains blocked (entry 043). Record each run in
[dedicated-server-execution.md](dedicated-server-execution.md). Application design:
[Boards](../development/boards.md).

| Script (in `infra/dedicated-server/`) | Who | What |
|---|---|---|
| `p21-install-boards.sh` | root on `godseye-pro` | Idempotent install: user, database, secrets, service, edge forward, Caddy site, nightly dump. |
| `p21-boards-signup-window.sh open [minutes]\|close\|status` | root on `godseye-pro` | Time-boxed self-registration window that closes itself. |
| `p21-check-boards.sh [--enroll]` | root on `godseye-pro` | Post-deploy check through the real edge and certificate. `--enroll` creates the check account once. |
| `bun run test:e2e:boards-hosted` | **owner**, WireGuard workstation | Browser journey: sign-in, board creation, sharing, live co-editing, cleanup. |

## 1. Decisions and defaults

| Setting | Default | Variable |
|---|---|---|
| Hostname | `boards.godseye.lucasschimmel.fr` | `BOARDS_HOSTNAME` |
| Exposure | `private`: WireGuard only, like the console | `BOARDS_EXPOSURE=private\|public` |
| Self-registration | closed (`BOARDS_ALLOW_SIGNUP=false`), opened only in a window | `BOARDS_ALLOW_SIGNUP` |
| Database | `godseye_boards` on the control PostgreSQL cluster | `BOARDS_DB_NAME`, `BOARDS_DB_ROLE` |
| Edge request body limit | `176MB` (20 images of 8 MiB data URL plus a 5 MiB scene) | `BOARDS_MAX_BODY` |

**Owner decisions (2026-12-10):** the three defaults above are confirmed: hostname
`boards.godseye.lucasschimmel.fr`, WireGuard-only like the console, self-registration closed with the
owner creating the accounts. They stay variables so a later change needs no script edit. `public`
refuses to install with sign-up open.

- **private:** the site is served on the edge's private listener (container `:8443`, published only on
  the private address `10.20.1.11:443`). The certificate is issued by Let's Encrypt with DNS-01 through
  OVH, with the same credentials and the same `tls` directive as the console. Because `*.godseye`
  resolves publicly, the zone requires an A record `boards.godseye.lucasschimmel.fr` → `10.20.1.11`
  at OVH (the console's record shields it from the wildcard the same way). No AAAA record is needed.
- **public:** the site is served on the public listener (IPv4 and IPv6). The wildcard A and AAAA records
  already point there. The certificate is per-host HTTP-01, like application hosts.

## 2. Architecture

```
browser ──TLS──> godseye-edge (Caddy container)
                   sites.d/boards.caddy: reverse_proxy 172.30.0.1:4500
                     /api/boards/*/events with flush_interval -1 (server-sent events, never buffered)
                 ──> godseye-edge-forward-4500.socket (systemd-socket-proxyd, edge gateway only)
                 ──> godseye-boards.service: vite preview of the built app on 127.0.0.1:4500
                 ──> PostgreSQL 17 control cluster, database godseye_boards (127.0.0.1:5432)
```

- **One process.** The live hub (presence, relays, revocations) is in memory, so exactly one Boards
  process serves every connection. Do not add replicas.
- **Service user.** `godseye-boards` is a system user without shell or home. The unit runs with
  `ProtectSystem=strict`, no capabilities, `NoNewPrivileges`, and `InaccessiblePaths` over `/etc/godseye`,
  `/var/lib/godseye`, `/etc/openbao`, `/etc/pgbackrest` and the checkout's `.local`. The only writable path
  is `apps/boards/node_modules/.vite-temp`, where Vite writes its bundled config at start (created by a
  privileged `ExecStartPre`).
- **Host allow-list.** `vite preview` answers only the hostname of `BOARDS_BASE_URL` and loopback
  (`apps/boards/vite.config.ts`); any other `Host` gets 403.
- **Working directory.** TanStack Start's preview plugin loads `dist/server/server.js` relative to the
  working directory, so the unit runs from `apps/boards`.
- **Edge wiring.** `p10-install-edge-caddy.sh` now imports `/etc/caddy/sites.d/*.caddy` (root-owned
  static sites) before the per-environment `apps.d` routes and the unknown-host catch-all. The guest
  firewall (`guest/g01-guest-firewall.sh`) allows the edge bridge to reach `172.30.0.1:4500`.
- **Deploys.** `p07-deploy-platform.sh` rebuilds Boards (`bun run build:boards`) and restarts it on every
  deploy once the unit is enabled. `p21-install-boards.sh` refuses to run unless `/opt/godseye` is
  `main` at `origin/main` without tracked changes.

## 3. Secrets

`/etc/godseye/boards.env` (0600 root, read by systemd before it drops privileges) holds
`BOARDS_AUTH_SECRET` (48 random bytes) and `BOARDS_DATABASE_URL` (role `godseye_boards` with a random
hex password). Both are generated on the first run and reused afterwards; they are never printed or
committed. A root-only file was chosen over OpenBao so that a sealed OpenBao after a reboot does not keep
Boards down. Losing the auth secret only signs everyone out: password hashes do not depend on it.

The check account (`/etc/godseye/boards-check.env`, 0600 root) holds a generated password and the id of
its fixture board. The browser journey uses two real accounts whose credentials stay in the owner's
password manager and are passed as environment variables for the run only.

## 4. Persistent state and backups

- The database `godseye_boards` lives on the control PostgreSQL 17 cluster, so it is covered by the
  cluster's pgBackRest stanza and by the Proxmox backups of the `pro` VM. `PUBLIC` has no right on it;
  the role is not superuser and cannot create databases or roles.
- `godseye-boards-dump.timer` writes a nightly `pg_dump -Fc` to `/var/backups/godseye-boards`
  (14 kept), so Boards alone can be restored without a point-in-time recovery of the control cluster.
- **Off-site recovery is currently degraded:** on 14 December, B2 rejected pgBackRest requests
  with a transaction cap error and restic could not read the repository config. The verified Boards
  restore used a local dump. Check that any VM backup postdates installation before using it.

Restore Boards alone from a dump:

```sh
systemctl stop godseye-boards
su - postgres -c "pg_restore --clean --if-exists --no-owner --role=godseye_boards -d godseye_boards /var/backups/godseye-boards/<file>.dump"
systemctl start godseye-boards
```

## 5. Procedure

1. **Repository.** Merge to `main` and deploy it: `GODSEYE_DEPLOY_REF=main bash p07-deploy-platform.sh`.
2. **Edge.** Rerun `p10-install-edge-caddy.sh` with the usual `GODSEYE_WG_BIND` and `GODSEYE_CADDY_IMAGE`
   so the Caddyfile gains the `sites.d` import. The edge restarts (rollback copy printed).
3. **Firewall.** `bash guest/g01-guest-firewall.sh apply pro`, open a new SSH session, then
   `bash guest/g01-guest-firewall.sh commit pro` (the 5-minute auto-rollback covers a lockout).
4. **DNS (private only, owner).** A record `boards.godseye.lucasschimmel.fr` → `10.20.1.11` at OVH.
5. **Install.** `bash /opt/godseye/infra/dedicated-server/p21-install-boards.sh` (add `BOARDS_EXPOSURE`,
   `BOARDS_HOSTNAME` or `BOARDS_ALLOW_SIGNUP` if the owner chose differently). It waits for the service,
   writes the site, validates it in the running edge and reloads it, or restores the previous site.
6. **Accounts.** `bash p21-boards-signup-window.sh open 15`; the owner and the people concerned create
   their accounts at the hosted URL; `bash p21-check-boards.sh --enroll` creates the check account;
   `bash p21-boards-signup-window.sh close` (the window closes itself otherwise).
7. **Server check.** `bash p21-check-boards.sh`: every line must be `PASS` (exit 0).
8. **Browser journey** from a workstation on WireGuard, with two accounts:

   ```sh
   GODSEYE_BOARDS_HOSTED_OWNER_EMAIL=… GODSEYE_BOARDS_HOSTED_OWNER_PASSWORD=… \
   GODSEYE_BOARDS_HOSTED_PEER_EMAIL=… GODSEYE_BOARDS_HOSTED_PEER_PASSWORD=… \
   bun run test:e2e:boards-hosted
   ```

9. Record the run, the commit and both check results in the execution ledger.

## 6. What the checks prove

`p21-check-boards.sh` verifies: the service, forward socket and dump timer are active; the service runs
as `godseye-boards` with `NODE_ENV=production` and a 0600 root env file; loopback answers `/login` and
refuses an unknown `Host`; HTTPS through the chosen listener answers 200 with a verified certificate and
HSTS (and over IPv6 when public); the other listener does not serve Boards; self-registration is refused
while closed; the check account signs in and its session resolves; its board's event stream opens
through the edge as `text/event-stream` and delivers `hello` within 5 seconds, which a buffering proxy
would withhold; an anonymous stream gets 401; a dump younger than 26 hours exists (a warning on the first
night). The fixture board is inserted directly in the database by `--enroll`; board creation through the
application is the browser journey's job.

`test:e2e:boards-hosted` signs in two accounts, creates a board through the UI, sees the live state, shares
the board by e-mail, sees both people present, draws in one browser and sees it in the other, reloads to
confirm it was stored, and deletes the board.

## 7. Rollback

Each install run prints `/var/lib/godseye/rollback/p21-install-boards-<timestamp>/` with the previous env
file, site and units. To remove Boards from the edge and stop it:

```sh
systemctl disable --now godseye-boards godseye-boards-dump.timer godseye-edge-forward-4500.socket
rm /etc/godseye/caddy/sites.d/boards.caddy
docker exec godseye-edge caddy reload --config /etc/caddy/Caddyfile
```

The database, its role and the dumps are kept; drop them only by a separate, explicit decision.

## 8. Known limits

- Live text is element-granular, and the hub is single-process (see the Boards guide).
- There is no invitation flow: accounts are created during a sign-up window, and sharing uses the e-mail
  address of an existing account.
- The edge body limit follows the application's own bounds; lowering it requires lowering
  `filesPerSave` or `fileBytes` in `apps/boards/src/server/limits.ts`.
- Restarting the service (deploy, sign-up window) cuts open live streams; browsers reconnect and re-read
  their board.
