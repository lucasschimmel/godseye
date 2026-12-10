#!/usr/bin/env bash
# P21: hosts Boards (apps/boards) on the pro guest behind the edge Caddy. Prepared 2026-12-10, NOT yet
# executed on the server. Run as root on godseye-pro, from the deployed checkout:
#   bash /opt/godseye/infra/dedicated-server/p21-install-boards.sh
# Preconditions: p07-deploy-platform.sh deployed `main` to /opt/godseye; the edge was (re)installed by
# p10-install-edge-caddy.sh with the `import /etc/caddy/sites.d/*.caddy` line; the guest firewall (g01)
# allows the edge bridge to reach ${EDGE_GATEWAY}:${BOARDS_PORT}. Operations: docs/operations/boards-hosting.md.
#
# What it installs (idempotent; a rerun keeps the secrets, the database and the data):
#   * system user ${SERVICE_USER} (no shell, no home). Boards never runs as the control API's user, so a
#     compromise of Boards cannot read /etc/godseye/control-api.env, OpenBao material or control state.
#   * database ${DB_NAME} owned by role ${DB_ROLE} on the control PostgreSQL cluster (127.0.0.1:5432).
#     It is covered by that cluster's pgBackRest stanza and the VM backups; a nightly logical dump
#     (godseye-boards-dump.timer, ${DUMP_DIR}) restores Boards alone without rewinding the control database.
#   * ${ENV_FILE} (0600 root): BOARDS_AUTH_SECRET and BOARDS_DATABASE_URL are generated here once, never
#     printed and never committed. systemd reads the file as root before dropping privileges.
#   * godseye-boards.service: `vite preview` of the built app (as the console), NODE_ENV=production, on
#     127.0.0.1:${BOARDS_PORT} only, read-only system, no capabilities. One process: the live hub is in memory.
#   * godseye-edge-forward-${BOARDS_PORT}.socket: the edge reaches Boards on ${EDGE_GATEWAY}:${BOARDS_PORT} only.
#   * ${SITE_FILE}: the Caddy site block, validated by the running edge before a reload.
#
# Exposure (BOARDS_EXPOSURE):
#   private (default)  site on the WireGuard listener (container :8443, published on the private address
#                      only), certificate by Let's Encrypt DNS-01 through OVH like the console. The owner
#                      must publish an A record ${BOARDS_HOSTNAME} -> private address (10.20.1.11) so that the
#                      public wildcard *.godseye does not answer for it.
#   public             site on the public listener (IPv4 and IPv6), per-host HTTP-01 like app hosts. The
#                      wildcard A/AAAA records already point there; sign-up must stay closed.
# Sign-up (BOARDS_ALLOW_SIGNUP, default false): accounts are created during a short window opened by
# p21-boards-signup-window.sh, which closes itself.
#
# Rollback: the run prints a rollback directory holding the previous unit, env, and site files. Restore
# them, or remove Boards with
#   systemctl disable --now godseye-boards godseye-boards-dump.timer godseye-edge-forward-4500.socket
#   rm /etc/godseye/caddy/sites.d/boards.caddy && docker exec godseye-edge caddy reload --config /etc/caddy/Caddyfile
# The database and its dumps are never dropped by this script.
set -euo pipefail

BOARDS_HOSTNAME="${BOARDS_HOSTNAME:-boards.godseye.lucasschimmel.fr}"
BOARDS_EXPOSURE="${BOARDS_EXPOSURE:-private}"
BOARDS_ALLOW_SIGNUP="${BOARDS_ALLOW_SIGNUP:-false}"
BOARDS_PORT="${BOARDS_PORT:-4500}"
# Largest legitimate request: one save of 20 images (8 MiB data URL each) plus a 5 MiB scene
# (apps/boards/src/server/limits.ts). Lower it only together with those limits.
BOARDS_MAX_BODY="${BOARDS_MAX_BODY:-176MB}"
DEPLOY_REF="${GODSEYE_DEPLOY_REF:-main}"
REPO_DIR="${GODSEYE_REPO_DIR:-/opt/godseye}"
APP_DIR="${REPO_DIR}/apps/boards"
SERVICE_USER="${BOARDS_SERVICE_USER:-godseye-boards}"
ENV_FILE="${BOARDS_ENV_FILE:-/etc/godseye/boards.env}"
DB_NAME="${BOARDS_DB_NAME:-godseye_boards}"
DB_ROLE="${BOARDS_DB_ROLE:-godseye_boards}"
DB_PORT="${BOARDS_DB_PORT:-5432}"
DUMP_DIR="${BOARDS_DUMP_DIR:-/var/backups/godseye-boards}"
DUMP_KEEP="${BOARDS_DUMP_KEEP:-14}"
EDGE_CONTAINER="${GODSEYE_EDGE_CONTAINER:-godseye-edge}"
EDGE_GATEWAY="${GODSEYE_EDGE_GATEWAY:-172.30.0.1}"
CADDYFILE_DIR="${CADDYFILE_DIR:-/etc/godseye/caddy}"
SITE_FILE="${CADDYFILE_DIR}/sites.d/boards.caddy"
LIB_DIR="${GODSEYE_LIB_DIR:-/usr/local/lib/godseye}"
UNIT_DIR=/etc/systemd/system
# Same default as the console certificate in p10-install-edge-caddy.sh (DNS-01 through OVH EU; the
# credentials are already in the edge environment rendered from OpenBao). BOARDS_TLS_DIRECTIVE overrides it.
DNS01_TLS_DIRECTIVE='tls {
		dns ovh {
			endpoint ovh-eu
			application_key {env.OVH_APPLICATION_KEY}
			application_secret {env.OVH_APPLICATION_SECRET}
			consumer_key {env.OVH_CONSUMER_KEY}
		}
	}'

fail() { echo "p21: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "must run as root"
[[ "${BOARDS_HOSTNAME}" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || fail "invalid BOARDS_HOSTNAME"
[[ "${BOARDS_PORT}" =~ ^[0-9]{4,5}$ ]] || fail "invalid BOARDS_PORT"
[[ "${BOARDS_MAX_BODY}" =~ ^[0-9]+(KB|MB)$ ]] || fail "invalid BOARDS_MAX_BODY"
case "${BOARDS_ALLOW_SIGNUP}" in true|false) ;; *) fail "BOARDS_ALLOW_SIGNUP must be true or false" ;; esac
case "${BOARDS_EXPOSURE}" in
  private)
    SITE_ADDRESS="https://${BOARDS_HOSTNAME}:8443"
    TLS_DIRECTIVE="${BOARDS_TLS_DIRECTIVE:-$DNS01_TLS_DIRECTIVE}" ;;
  public)
    [ "${BOARDS_ALLOW_SIGNUP}" = false ] || fail "a public instance keeps sign-up closed (use p21-boards-signup-window.sh)"
    SITE_ADDRESS="https://${BOARDS_HOSTNAME}"
    # Empty: Caddy's automatic HTTPS, per-host HTTP-01/TLS-ALPN on the public listener.
    TLS_DIRECTIVE="${BOARDS_TLS_DIRECTIVE:-}" ;;
  *) fail "BOARDS_EXPOSURE must be private or public" ;;
esac

# Deployments happen from `main` only: the checkout p07-deploy-platform.sh left, unmodified.
[ "${DEPLOY_REF}" = main ] || fail "GODSEYE_DEPLOY_REF=${DEPLOY_REF}; Boards is hosted only from a main deploy"
g=(git -c safe.directory="${REPO_DIR}" -C "${REPO_DIR}")
BRANCH="$("${g[@]}" rev-parse --abbrev-ref HEAD)"
[ "${BRANCH}" = "${DEPLOY_REF}" ] || fail "${REPO_DIR} is on ${BRANCH}, expected ${DEPLOY_REF}: run p07-deploy-platform.sh first"
[ "$("${g[@]}" rev-parse HEAD)" = "$("${g[@]}" rev-parse refs/remotes/origin/main)" ] \
  || fail "${REPO_DIR} HEAD differs from origin/main: run p07-deploy-platform.sh first"
"${g[@]}" diff --quiet HEAD -- || fail "${REPO_DIR} has tracked local changes"
grep -q '^import /etc/caddy/sites.d/\*.caddy$' "${CADDYFILE_DIR}/Caddyfile" \
  || fail "the edge Caddyfile does not import sites.d: rerun p10-install-edge-caddy.sh first"
docker inspect --format '{{.State.Running}}' "${EDGE_CONTAINER}" | grep -qx true || fail "edge container ${EDGE_CONTAINER} is not running"
systemctl is-active --quiet postgresql || fail "the control PostgreSQL cluster is not active"

ROLLBACK_DIR="/var/lib/godseye/rollback/p21-install-boards-$(date -u +%Y%m%dT%H%M%SZ)"
install -d -m 0700 "${ROLLBACK_DIR}"
for file in "${ENV_FILE}" "${SITE_FILE}" "${UNIT_DIR}/godseye-boards.service" \
  "${UNIT_DIR}/godseye-boards-dump.service" "${UNIT_DIR}/godseye-boards-dump.timer"; do
  [ ! -f "$file" ] || cp -a "$file" "${ROLLBACK_DIR}/"
done
echo "Rollback copy: ${ROLLBACK_DIR}"

echo "[p21] service user ${SERVICE_USER}"
id "${SERVICE_USER}" >/dev/null 2>&1 \
  || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "${SERVICE_USER}"

echo "[p21] build apps/boards from ${DEPLOY_REF} ($("${g[@]}" rev-parse --short HEAD))"
(cd "${REPO_DIR}" && bun run build:boards)
chown -R godseye:godseye "${APP_DIR}/dist"
[ -f "${APP_DIR}/dist/server/server.js" ] || fail "build produced no server bundle"

# --- secrets and database ---------------------------------------------------------------------------
read_existing() { [ -f "${ENV_FILE}" ] && grep -m1 "^$1=" "${ENV_FILE}" | cut -d= -f2- || true; }
AUTH_SECRET="$(read_existing BOARDS_AUTH_SECRET)"
DB_URL="$(read_existing BOARDS_DATABASE_URL)"
[ -n "${AUTH_SECRET}" ] || AUTH_SECRET="$(openssl rand -base64 48 | tr -d '\n')"

echo "[p21] database ${DB_NAME} (role ${DB_ROLE})"
ROLE_EXISTS="$(su - postgres -c "psql -p ${DB_PORT} -tAc \"SELECT 1 FROM pg_roles WHERE rolname='${DB_ROLE}'\"")"
if [ -z "${DB_URL}" ] || [ "${ROLE_EXISTS}" != 1 ]; then
  # Hex keeps the password URL-safe. It reaches psql on stdin, never on a command line.
  DB_PASS="$(openssl rand -hex 32)"
  su - postgres -c "psql -p ${DB_PORT} -v ON_ERROR_STOP=1 -q" <<SQL
SET log_statement = 'none';
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${DB_ROLE}') THEN
    CREATE ROLE ${DB_ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 20;
  END IF;
END
\$\$;
ALTER ROLE ${DB_ROLE} PASSWORD '${DB_PASS}';
SQL
  DB_URL="postgresql://${DB_ROLE}:${DB_PASS}@127.0.0.1:${DB_PORT}/${DB_NAME}"
  unset DB_PASS
fi
su - postgres -c "psql -p ${DB_PORT} -tAc \"SELECT 1 FROM pg_database WHERE datname='${DB_NAME}'\"" | grep -q 1 \
  || su - postgres -c "createdb -p ${DB_PORT} -O ${DB_ROLE} ${DB_NAME}"
su - postgres -c "psql -p ${DB_PORT} -v ON_ERROR_STOP=1 -q" <<SQL
REVOKE ALL ON DATABASE ${DB_NAME} FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE ${DB_NAME} TO ${DB_ROLE};
SQL

echo "[p21] environment ${ENV_FILE}"
install -d -m 0755 "$(dirname "${ENV_FILE}")"
umask 077
cat >"${ENV_FILE}.new" <<ENVEOF
NODE_ENV=production
BOARDS_HOST=127.0.0.1
BOARDS_PORT=${BOARDS_PORT}
BOARDS_BASE_URL=https://${BOARDS_HOSTNAME}
BOARDS_ALLOW_SIGNUP=${BOARDS_ALLOW_SIGNUP}
BOARDS_AUTH_SECRET=${AUTH_SECRET}
BOARDS_DATABASE_URL=${DB_URL}
ENVEOF
umask 022
chown root:root "${ENV_FILE}.new"
chmod 0600 "${ENV_FILE}.new"
mv "${ENV_FILE}.new" "${ENV_FILE}"
unset AUTH_SECRET DB_URL

# --- service ------------------------------------------------------------------------------------------
# Vite bundles vite.config.ts into <nearest node_modules>/.vite-temp before loading it: that single
# directory is created for the service user and is the only writable path.
VITE_TEMP="${APP_DIR}/node_modules/.vite-temp"
echo "[p21] unit godseye-boards.service"
cat >"${UNIT_DIR}/godseye-boards.service" <<UNIT
[Unit]
Description=G.O.D.S.E.Y.E Boards (Excalidraw whiteboards)
After=network-online.target postgresql.service
Wants=network-online.target postgresql.service

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStartPre=+/usr/bin/install -d -m 0700 -o ${SERVICE_USER} -g ${SERVICE_USER} ${VITE_TEMP}
ExecStart=/usr/bin/node ${REPO_DIR}/node_modules/vite/bin/vite.js preview --config ${APP_DIR}/vite.config.ts
Restart=always
RestartSec=3
UMask=0077
MemoryMax=1G
NoNewPrivileges=true
CapabilityBoundingSet=
AmbientCapabilities=
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=-${VITE_TEMP}
InaccessiblePaths=-/etc/godseye -/var/lib/godseye -/etc/openbao -/etc/pgbackrest -/var/lib/jenkins -${REPO_DIR}/.local
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
RestrictSUIDSGID=true
RestrictRealtime=true
RestrictNamespaces=true
LockPersonality=true
SystemCallArchitectures=native
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

[Install]
WantedBy=multi-user.target
UNIT

# The edge reaches Boards through a socket proxy on the edge bridge gateway (same pattern as 4300/4301).
cat >"${UNIT_DIR}/godseye-edge-forward-${BOARDS_PORT}.socket" <<UNIT
[Unit]
Description=G.O.D.S.E.Y.E edge forward ${EDGE_GATEWAY}:${BOARDS_PORT} -> 127.0.0.1:${BOARDS_PORT} (Boards)

[Socket]
ListenStream=${EDGE_GATEWAY}:${BOARDS_PORT}
FreeBind=true

[Install]
WantedBy=sockets.target
UNIT
cat >"${UNIT_DIR}/godseye-edge-forward-${BOARDS_PORT}.service" <<UNIT
[Unit]
Description=G.O.D.S.E.Y.E edge forward worker ${BOARDS_PORT} (Boards)
Requires=godseye-edge-forward-${BOARDS_PORT}.socket
After=godseye-edge-forward-${BOARDS_PORT}.socket

[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:${BOARDS_PORT}
DynamicUser=yes
PrivateTmp=yes
NoNewPrivileges=yes
UNIT

# Nightly logical dump: Boards-only restore without a point-in-time recovery of the control cluster.
echo "[p21] nightly dump to ${DUMP_DIR} (keeps ${DUMP_KEEP})"
install -d -m 0700 -o postgres -g postgres "${DUMP_DIR}"
install -d -m 0755 "${LIB_DIR}"
cat >"${LIB_DIR}/boards-dump.sh" <<DUMP
#!/usr/bin/env bash
set -euo pipefail
umask 077
target="${DUMP_DIR}/${DB_NAME}-\$(date -u +%Y%m%dT%H%M%SZ).dump"
pg_dump -p ${DB_PORT} -Fc --no-owner -f "\$target.partial" ${DB_NAME}
mv "\$target.partial" "\$target"
ls -1t ${DUMP_DIR}/${DB_NAME}-*.dump | tail -n +$((DUMP_KEEP + 1)) | xargs -r rm -f --
DUMP
chown root:root "${LIB_DIR}/boards-dump.sh"
chmod 0755 "${LIB_DIR}/boards-dump.sh"
cat >"${UNIT_DIR}/godseye-boards-dump.service" <<UNIT
[Unit]
Description=G.O.D.S.E.Y.E Boards logical dump
After=postgresql.service
Requires=postgresql.service

[Service]
Type=oneshot
User=postgres
Group=postgres
ExecStart=${LIB_DIR}/boards-dump.sh
NoNewPrivileges=true
PrivateTmp=true
UNIT
cat >"${UNIT_DIR}/godseye-boards-dump.timer" <<UNIT
[Unit]
Description=Nightly G.O.D.S.E.Y.E Boards logical dump

[Timer]
OnCalendar=*-*-* 03:40:00
RandomizedDelaySec=10m
Persistent=true

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable "godseye-edge-forward-${BOARDS_PORT}.socket" godseye-boards.service godseye-boards-dump.timer
systemctl restart "godseye-edge-forward-${BOARDS_PORT}.socket" godseye-boards.service
systemctl start godseye-boards-dump.timer

echo "[p21] waiting for Boards on 127.0.0.1:${BOARDS_PORT}"
for _ in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: ${BOARDS_HOSTNAME}" "http://127.0.0.1:${BOARDS_PORT}/login" || true)"
  [ "$code" = 200 ] && break
  sleep 2
done
[ "${code:-}" = 200 ] || { journalctl -u godseye-boards -n 40 --no-pager >&2; fail "Boards did not answer /login (last HTTP ${code:-none})"; }

# --- edge site block ------------------------------------------------------------------------------------
echo "[p21] edge site ${SITE_ADDRESS} (${BOARDS_EXPOSURE})"
install -d -m 0755 "$(dirname "${SITE_FILE}")"
cat >"${SITE_FILE}.new" <<CADDYEOF
# Boards (apps/boards), written by p21-install-boards.sh. Exposure: ${BOARDS_EXPOSURE}.
${SITE_ADDRESS} {
	${TLS_DIRECTIVE}
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options nosniff
		X-Frame-Options DENY
		Referrer-Policy same-origin
		-Server
	}
	request_body {
		max_size ${BOARDS_MAX_BODY}
	}
	# Live channel: server-sent events must reach the browser as they are written, never buffered.
	@events path /api/boards/*/events
	handle @events {
		reverse_proxy ${EDGE_GATEWAY}:${BOARDS_PORT} {
			flush_interval -1
		}
	}
	handle {
		reverse_proxy ${EDGE_GATEWAY}:${BOARDS_PORT}
	}
}
CADDYEOF
chmod 0644 "${SITE_FILE}.new"
mv "${SITE_FILE}.new" "${SITE_FILE}"

restore_site() {
  echo "Edge rejected the Boards site: restoring ${ROLLBACK_DIR}" >&2
  if [ -f "${ROLLBACK_DIR}/boards.caddy" ]; then cp -a "${ROLLBACK_DIR}/boards.caddy" "${SITE_FILE}"; else rm -f "${SITE_FILE}"; fi
  docker exec "${EDGE_CONTAINER}" caddy reload --config /etc/caddy/Caddyfile || true
  exit 1
}
docker exec "${EDGE_CONTAINER}" caddy validate --config /etc/caddy/Caddyfile || restore_site
docker exec "${EDGE_CONTAINER}" caddy reload --config /etc/caddy/Caddyfile || restore_site

echo "[p21] installed. Next: certificate issuance can take a minute; then run p21-check-boards.sh."
[ "${BOARDS_EXPOSURE}" = private ] \
  && echo "DNS: ${BOARDS_HOSTNAME} must have its own A record to the private address (owner action at OVH)."
