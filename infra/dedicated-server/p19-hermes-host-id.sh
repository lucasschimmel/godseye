#!/usr/bin/env bash
# P19 - OWNER-RUN, root on godseye-pro. Creates (once) and prints this server's ChatGPT plan-usage host id:
#   ssh godseye-pro sudo bash /opt/godseye/infra/dedicated-server/p19-hermes-host-id.sh
#
# OpenAI's "Sign in with ChatGPT" programme binds each credential to one `ext_agent_host_id`. A
# self-hosted server keeps its own id: the owner signs in on their own computer with
# `bun scripts/hermes-chatgpt-login.ts --host-id <this value>`, then copies the credential here
# (docs/development/hermes-subscriptions.md). The id is an identifier, not a secret; it is never
# regenerated once created, because a new id would orphan the existing credential.
set -euo pipefail
umask 022

STATE_DIR="${GODSEYE_STATE_DIR:-/var/lib/godseye/state}"
HOST_ID_FILE="${GODSEYE_HERMES_HOST_ID_FILE:-${STATE_DIR}/hermes-ext-agent-host-id}"
FORMAT='^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'

fail() { echo "[p19-host-id] $*" >&2; exit 1; }
[ "$#" -eq 0 ] || fail "usage: $0 (no arguments)"
[ "$(id -u)" -eq 0 ] || fail "run as root (sudo)"
[ -d "$STATE_DIR" ] || fail "state directory ${STATE_DIR} is missing (p07-deploy-platform.sh creates it)"

if [ ! -e "$HOST_ID_FILE" ]; then
  value="urn:uuid:$(cat /proc/sys/kernel/random/uuid)"
  [[ "$value" =~ $FORMAT ]] || fail "the kernel did not return a version 4 UUID"
  stage="$(mktemp "${HOST_ID_FILE}.XXXXXX")"
  printf '%s\n' "$value" >"$stage"
  chmod 0644 "$stage"
  mv -n "$stage" "$HOST_ID_FILE"
  [ ! -e "$stage" ] || fail "a concurrent run created the host id first; rerun to print it"
fi
[ -f "$HOST_ID_FILE" ] && [ ! -L "$HOST_ID_FILE" ] || fail "${HOST_ID_FILE} must be a regular file"
value="$(cat "$HOST_ID_FILE")"
[[ "$value" =~ $FORMAT ]] || fail "${HOST_ID_FILE} does not hold a urn:uuid host id"
echo "$value"
