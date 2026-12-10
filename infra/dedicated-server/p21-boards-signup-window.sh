#!/usr/bin/env bash
# P21: time-boxed Boards sign-up window (run as root on godseye-pro). Prepared 2026-12-10, not yet executed.
#
#   bash p21-boards-signup-window.sh open [minutes]   allow self-registration, close automatically (default 30)
#   bash p21-boards-signup-window.sh close            disable self-registration now
#   bash p21-boards-signup-window.sh status           print the current policy and the pending auto-close
#
# A hosted instance runs with BOARDS_ALLOW_SIGNUP=false (there is no invitation flow yet): the owner opens a
# window, the people concerned create their account, and the window closes itself through a transient
# systemd timer even if nobody runs `close`. Each change restarts godseye-boards, which cuts open live
# streams; browsers reconnect and re-read their board on their own.
set -euo pipefail

ENV_FILE="${BOARDS_ENV_FILE:-/etc/godseye/boards.env}"
SERVICE=godseye-boards.service
CLOSE_UNIT=godseye-boards-signup-close
SELF="$(readlink -f "$0")"

[ "$(id -u)" = 0 ] || { echo "must run as root" >&2; exit 77; }
[ -f "${ENV_FILE}" ] || { echo "${ENV_FILE} missing: run p21-install-boards.sh first" >&2; exit 1; }

set_policy() {
  # Rewrite a 0600 root copy, then replace atomically: the secrets in the file are never printed.
  local tmp
  tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
  chmod 0600 "$tmp"
  grep -v '^BOARDS_ALLOW_SIGNUP=' "${ENV_FILE}" >"$tmp" || true
  echo "BOARDS_ALLOW_SIGNUP=$1" >>"$tmp"
  mv "$tmp" "${ENV_FILE}"
  systemctl restart "${SERVICE}"
}
current() { grep -m1 '^BOARDS_ALLOW_SIGNUP=' "${ENV_FILE}" | cut -d= -f2- || true; }

case "${1:-}" in
  open)
    MINUTES="${2:-30}"
    [[ "${MINUTES}" =~ ^[0-9]+$ ]] && [ "${MINUTES}" -ge 1 ] && [ "${MINUTES}" -le 240 ] \
      || { echo "minutes must be 1-240" >&2; exit 64; }
    # Arm the automatic close before opening, so a failure later never leaves sign-up open.
    systemctl stop "${CLOSE_UNIT}.timer" 2>/dev/null || true
    systemd-run --quiet --unit="${CLOSE_UNIT}" --on-active="${MINUTES}m" /bin/bash "${SELF}" close
    set_policy true
    echo "Sign-up OPEN for ${MINUTES} minutes (auto-close: ${CLOSE_UNIT}.timer)."
    ;;
  close)
    set_policy false
    systemctl stop "${CLOSE_UNIT}.timer" 2>/dev/null || true
    echo "Sign-up CLOSED."
    ;;
  status)
    echo "BOARDS_ALLOW_SIGNUP=$(current)"
    systemctl list-timers --all --no-pager "${CLOSE_UNIT}.timer" || true
    ;;
  *) echo "usage: $0 open [minutes]|close|status" >&2; exit 64 ;;
esac
