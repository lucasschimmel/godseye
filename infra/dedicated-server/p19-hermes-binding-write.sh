#!/usr/bin/env bash
# P19 - OWNER-RUN, interactive, root on godseye-pro. Writes the Hermes provider binding into OpenBao:
#   ssh -t godseye-pro sudo /opt/godseye/infra/dedicated-server/p19-hermes-binding-write.sh \
#     --project <project uuid> --environment <environment uuid> --role operations|security|research-marketing
#
# Creates `godseye/bindings/hermes` field `document` = [{projectId, environmentId, role, apiKey}] (the array
# render-bindings.sh validates and the control API reads). Create-only (KV v2 check-and-set 0): an existing
# document is never overwritten or read; to change it, the owner edits it with their own OpenBao session.
#
# Two silent prompts: a short-lived OpenBao admin token, then the OpenAI API key. Neither value is accepted
# as an argument, placed in the environment of another process, echoed, logged or written to disk: both
# reach curl/jq on stdin or through a process-substitution config. After writing, restart the renderer and
# the control API (p19-activate-hermes.sh does it) and revoke the admin token.
set -euo pipefail
umask 077

BAO_ADDR="${GODSEYE_BAO_ADDR:-https://127.0.0.1:8200}"
BAO_CACERT="${GODSEYE_BAO_CACERT:-/etc/openbao/bao.crt}"
UUID='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

fail() { echo "[p19-binding] $*" >&2; exit 1; }
PROJECT="" ENVIRONMENT="" ROLE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --project) PROJECT="${2:-}"; shift 2 ;;
    --environment) ENVIRONMENT="${2:-}"; shift 2 ;;
    --role) ROLE="${2:-}"; shift 2 ;;
    *) fail "unknown argument (keys are never accepted as arguments)" ;;
  esac
done
[[ "$PROJECT" =~ $UUID ]] || fail "--project must be a lowercase UUID"
[[ "$ENVIRONMENT" =~ $UUID ]] || fail "--environment must be a lowercase UUID"
case "$ROLE" in operations | security | research-marketing) ;; *) fail "--role must be operations, security or research-marketing" ;; esac
[ "$(id -u)" -eq 0 ] || fail "run as root (sudo)"
[ -t 0 ] || fail "interactive terminal required (ssh -t)"
command -v jq >/dev/null || fail "jq is required"
trap 'unset BAO_ADMIN_TOKEN API_KEY' EXIT

curl -fsS --cacert "$BAO_CACERT" "${BAO_ADDR}/v1/sys/seal-status" | jq -e '.sealed == false' >/dev/null \
  || fail "OpenBao is sealed or unreachable; unseal it first"
bao_auth() { printf 'header = "X-Vault-Token: %s"\n' "$BAO_ADMIN_TOKEN"; }

read -rs -p "Short-lived OpenBao admin token: " BAO_ADMIN_TOKEN; echo >&2
[ -n "$BAO_ADMIN_TOKEN" ] || fail "empty value refused"
STATUS="$(curl -s -o /dev/null -w '%{http_code}' --cacert "$BAO_CACERT" -K <(bao_auth) "${BAO_ADDR}/v1/godseye/metadata/bindings/hermes")"
case "$STATUS" in
  200) fail "bindings/hermes already exists; it is not overwritten (edit it with your own OpenBao session)" ;;
  404) ;;
  *) fail "cannot check bindings/hermes (HTTP ${STATUS}); is the token valid?" ;;
esac

read -rs -p "OpenAI API key (input hidden): " API_KEY; echo >&2
[[ "$API_KEY" =~ ^[[:graph:]]{16,1024}$ ]] || fail "the key must be 16-1024 printable characters without spaces"

# The key enters jq on stdin (printf is a shell builtin: no argv), and the request body on curl's stdin.
printf '%s' "$API_KEY" | jq -Rs --arg p "$PROJECT" --arg e "$ENVIRONMENT" --arg r "$ROLE" \
  '{options: {cas: 0}, data: {document: ([{projectId: $p, environmentId: $e, role: $r, apiKey: .}] | tojson)}}' \
  | curl -fsS -o /dev/null --cacert "$BAO_CACERT" -K <(bao_auth) -X POST --data @- \
    "${BAO_ADDR}/v1/godseye/data/bindings/hermes" \
  || fail "OpenBao refused the write"
unset API_KEY
echo "[p19-binding] HERMES_BINDING_WRITTEN (value not printed). Next: sudo p19-activate-hermes.sh, then revoke the admin token."
