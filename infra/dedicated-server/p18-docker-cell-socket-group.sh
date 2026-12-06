#!/usr/bin/env bash
# Restrict the Docker cell helper socket to the control API user (run as root on godseye-pro).
#
# The socket was group-owned by `godseye`, a group the per-cell PostgreSQL units also join, so a
# compromised PostgreSQL cell could reach a helper that stops and starts other tenants' cells.
# This moves the socket to a dedicated group whose only member is the control API user.
#
# Idempotent. Rolls back to the previous socket unit if the helper does not answer afterwards.
#   p18-docker-cell-socket-group.sh <path to units/godseye-docker-cell-helper.socket>
set -euo pipefail

SOURCE=${1:?Path to units/godseye-docker-cell-helper.socket}
GROUP=godseye-cell-docker
API_USER=${GODSEYE_API_USER:-godseye}
UNIT=/etc/systemd/system/godseye-docker-cell-helper.socket
DROPIN_DIR=/etc/systemd/system/godseye-control-api.service.d
DROPIN="$DROPIN_DIR/docker-cell-helper-group.conf"
SOCKET=/run/godseye-docker-cell-helper.sock

[[ $(id -u) == 0 && -s "$SOURCE" ]]
grep -q "^SocketGroup=${GROUP}$" "$SOURCE"
id -u "$API_USER" >/dev/null

getent group "$GROUP" >/dev/null || groupadd --system "$GROUP"
usermod -aG "$GROUP" "$API_USER"
[[ $(getent group "$GROUP" | cut -d: -f4) == "$API_USER" ]]

install -d -m 0755 "$DROPIN_DIR"
printf '[Service]\nSupplementaryGroups=%s\n' "$GROUP" >"$DROPIN"
chmod 0644 "$DROPIN"

BACKUP="${UNIT}.bak-$(date -u +%Y%m%dT%H%M%SZ)"
cp -a "$UNIT" "$BACKUP"
install -o root -g root -m 0644 "$SOURCE" "$UNIT"
systemctl daemon-reload
systemctl restart godseye-docker-cell-helper.socket
systemctl restart godseye-control-api

for _ in $(seq 1 20); do
  [[ -S $SOCKET ]] && break
  sleep 1
done
if [[ $(stat -c '%U:%G:%a' "$SOCKET") == "root:${GROUP}:660" ]] &&
  curl -fsS --max-time 10 http://127.0.0.1:4301/api/v1/health >/dev/null; then
  echo "docker cell helper socket now root:${GROUP} 0660; control API healthy; backup ${BACKUP}"
else
  echo "verification failed, restoring ${BACKUP}" >&2
  cp -a "$BACKUP" "$UNIT"
  rm -f "$DROPIN"
  systemctl daemon-reload
  systemctl restart godseye-docker-cell-helper.socket
  systemctl restart godseye-control-api
  exit 1
fi
