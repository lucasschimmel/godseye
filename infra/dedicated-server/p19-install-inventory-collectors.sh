#!/usr/bin/env bash
# P19 - root, idempotent: installs the fixed read-only inventory collectors (ADR-022, plan section 5.1).
#   p19-install-inventory-collectors.sh dpkg [--check]       Proxmox host and every Debian/Ubuntu VM
#   p19-install-inventory-collectors.sh platform [--check]   godseye-pro only (deployed checkout bun.lock)
# Run from the staged infra/dedicated-server directory (needs bin/ and units/ next to this script).
#
# Installs bin/godseye-inventory-* into /usr/local/lib/godseye, the matching service + timer units,
# enables the daily timer and runs the collector once. Collectors have no network and no credential;
# they only write JSON files under /var/lib/godseye-inventory*. Submitting the files to the control API
# is an owner-run step (bin/godseye-inventory-submit, see docs/operations/hermes-activation.md).
# Optional: GODSEYE_INVENTORY_EXPOSURE=public|private|unknown (default private) is written to
# /etc/godseye/inventory.env (not a secret).
# Rollback: systemctl disable --now godseye-inventory-<kind>.timer; rm the unit files and binaries.
set -euo pipefail
umask 022

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIND="${1:?usage: $0 dpkg|platform [--check]}"
CHECK=0
[ "${2:-}" = "--check" ] && CHECK=1
LIB=/usr/local/lib/godseye
UNIT_DIR=/etc/systemd/system
ENV_FILE=/etc/godseye/inventory.env

log() { echo "[p19-inventory] $*"; }
fail() { echo "[p19-inventory] $*" >&2; exit 1; }

case "$KIND" in
  dpkg) BINS=(godseye-inventory-dpkg); NEEDS=(dpkg-query jq) ;;
  platform) BINS=(godseye-inventory-platform godseye-inventory-lockfile.mjs); NEEDS=(git) ;;
  *) fail "usage: $0 dpkg|platform [--check]" ;;
esac
SERVICE="godseye-inventory-${KIND}.service"
TIMER="godseye-inventory-${KIND}.timer"

[ "$(id -u)" -eq 0 ] || fail "run as root"
for tool in "${NEEDS[@]}"; do command -v "$tool" >/dev/null || fail "$tool is required"; done
if [ "$KIND" = platform ]; then
  id godseye >/dev/null 2>&1 || fail "service user godseye is missing (platform collector runs on godseye-pro)"
  command -v node >/dev/null || command -v bun >/dev/null || fail "node or bun is required"
fi

# same <source> <target>: 0 when the installed copy already matches.
same() { [ -f "$2" ] && cmp -s "$1" "$2"; }

step_files() {
  local name source target
  for name in "${BINS[@]}"; do
    source="${HERE}/bin/${name}"; target="${LIB}/${name}"
    [ -f "$source" ] || fail "missing ${source}"
    if same "$source" "$target"; then log "ok: ${target} is current"
    elif [ "$CHECK" = 1 ]; then log "would install ${target}"
    else install -d -m 0755 "$LIB"; install -m 0755 "$source" "$target"; log "installed ${target}"; fi
  done
  for name in "$SERVICE" "$TIMER"; do
    source="${HERE}/units/${name}"; target="${UNIT_DIR}/${name}"
    [ -f "$source" ] || fail "missing ${source}"
    if same "$source" "$target"; then log "ok: ${target} is current"
    elif [ "$CHECK" = 1 ]; then log "would install ${target}"
    else install -m 0644 "$source" "$target"; RELOAD=1; log "installed ${target}"; fi
  done
}

step_exposure() {
  local exposure="${GODSEYE_INVENTORY_EXPOSURE:-}"
  [ -n "$exposure" ] || { log "ok: exposure unchanged ($( [ -f "$ENV_FILE" ] && cat "$ENV_FILE" || echo 'default private'))"; return; }
  case "$exposure" in public | private | unknown) ;; *) fail "invalid GODSEYE_INVENTORY_EXPOSURE" ;; esac
  if [ -f "$ENV_FILE" ] && grep -qx "GODSEYE_INVENTORY_EXPOSURE=${exposure}" "$ENV_FILE"; then
    log "ok: exposure already ${exposure}"
  elif [ "$CHECK" = 1 ]; then log "would set exposure ${exposure} in ${ENV_FILE}"
  else
    install -d -m 0755 /etc/godseye
    printf 'GODSEYE_INVENTORY_EXPOSURE=%s\n' "$exposure" >"$ENV_FILE"; chmod 0644 "$ENV_FILE"
    log "set exposure ${exposure} in ${ENV_FILE}"
  fi
}

step_enable() {
  if [ "$CHECK" = 1 ]; then
    log "timer ${TIMER}: enabled=$(systemctl is-enabled "$TIMER" 2>/dev/null || echo no) active=$(systemctl is-active "$TIMER" 2>/dev/null || echo no)"
    log "last run of ${SERVICE}: $(systemctl show -p Result --value "$SERVICE" 2>/dev/null || echo unknown)"
    return
  fi
  [ "${RELOAD:-0}" = 0 ] || systemctl daemon-reload
  if systemctl is-enabled --quiet "$TIMER" 2>/dev/null && systemctl is-active --quiet "$TIMER"; then
    log "ok: ${TIMER} already enabled and active"
  else systemctl enable --now "$TIMER" >/dev/null; log "enabled ${TIMER}"; fi
  systemctl start "$SERVICE" || fail "${SERVICE} failed; see journalctl -u ${SERVICE}"
  log "collected once: $(journalctl -u "$SERVICE" -n 1 --no-pager -o cat 2>/dev/null || true)"
}

log "kind=${KIND} mode=$([ "$CHECK" = 1 ] && echo check || echo apply)"
step_files
step_exposure
step_enable
log "INVENTORY_COLLECTOR_${KIND^^}_$([ "$CHECK" = 1 ] && echo CHECKED || echo READY)"
