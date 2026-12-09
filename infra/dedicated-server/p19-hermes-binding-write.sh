#!/usr/bin/env bash
# P19 - OWNER-RUN, interactive, root on godseye-pro. Writes one Hermes provider binding into OpenBao:
#   ssh -t godseye-pro sudo /opt/godseye/infra/dedicated-server/p19-hermes-binding-write.sh \
#     --project <project uuid> --environment <environment uuid> --role operations|security|research-marketing \
#     [--provider openai|anthropic|gemini|mistral|openrouter] \
#     [--billing api|subscription --credential-file <path>] [--platform] [--append]
#
# Creates field `document` = [{projectId, environmentId, role, apiKey}] (the array render-bindings.sh
# validates and the control API reads) at `godseye/bindings/hermes` for OpenAI (the default) or
# `godseye/bindings/hermes-<provider>` for the other providers (ADR-026). Without --append it is
# create-only (KV v2 check-and-set 0): an existing document is never overwritten or read.
#
# --platform marks the entry `"scope": "platform"` (ADR-028): the key then serves only "all projects"
# conversations (read-only concierge, no tools), whose plans and audit are recorded in the given
# project/environment (the anchor). It never serves that environment's own conversations, and an
# environment key never serves the platform. Use a dedicated key.
#
# --append adds the entry to an existing document: the document is read through a pipe into jq only
# (never into a variable, argv or the terminal), an entry for the same project, environment, role and
# scope is refused, and the write uses check-and-set on the version read, so a concurrent edit fails.
#
# --billing subscription (OpenAI only) writes `godseye/bindings/hermes-openai-subscription` instead:
# [{projectId, environmentId, role, credential}] where `credential` is the file produced on the owner's
# own computer by `bun scripts/hermes-chatgpt-login.ts` (docs/development/hermes-subscriptions.md).
# The file is read by jq (its path only; its contents never reach argv), must be a root- or
# owner-only regular file, must name this server's host id (p19-hermes-host-id.sh) and must carry the
# chatgpt.tokens.use.direct scope. No key prompt is shown; delete the copied file afterwards (shred -u).
#
# Two silent prompts: a short-lived OpenBao admin token (skipped when p19-hermes-admin-session.sh hands
# its token over in BAO_ADMIN_TOKEN), then the provider API key. Neither value is accepted as an
# argument, echoed, logged or written to disk, and the key never enters any environment: both reach
# curl/jq on stdin or through a process-substitution config. After writing, restart the
# renderer and the control API (p19-activate-hermes.sh does it) and revoke the admin token.
set -euo pipefail
umask 077

BAO_ADDR="${GODSEYE_BAO_ADDR:-https://127.0.0.1:8200}"
BAO_CACERT="${GODSEYE_BAO_CACERT:-/etc/openbao/bao.crt}"
UUID='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

fail() { echo "[p19-binding] $*" >&2; exit 1; }
PROJECT="" ENVIRONMENT="" ROLE="" PROVIDER=openai BILLING=api CREDENTIAL_FILE="" PLATFORM=0 APPEND=0
HOST_ID_FILE="${GODSEYE_HERMES_HOST_ID_FILE:-/var/lib/godseye/state/hermes-ext-agent-host-id}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --project) PROJECT="${2:-}"; shift 2 ;;
    --environment) ENVIRONMENT="${2:-}"; shift 2 ;;
    --role) ROLE="${2:-}"; shift 2 ;;
    --provider) PROVIDER="${2:-}"; shift 2 ;;
    --billing) BILLING="${2:-}"; shift 2 ;;
    --credential-file) CREDENTIAL_FILE="${2:-}"; shift 2 ;;
    --platform) PLATFORM=1; shift ;;
    --append) APPEND=1; shift ;;
    *) fail "unknown argument (keys are never accepted as arguments)" ;;
  esac
done
[[ "$PROJECT" =~ $UUID ]] || fail "--project must be a lowercase UUID"
[[ "$ENVIRONMENT" =~ $UUID ]] || fail "--environment must be a lowercase UUID"
case "$ROLE" in operations | security | research-marketing) ;; *) fail "--role must be operations, security or research-marketing" ;; esac
case "$PROVIDER" in
  openai) BINDING=bindings/hermes; PROVIDER_LABEL=OpenAI ;;
  anthropic) BINDING=bindings/hermes-anthropic; PROVIDER_LABEL=Anthropic ;;
  gemini) BINDING=bindings/hermes-gemini; PROVIDER_LABEL="Google Gemini" ;;
  mistral) BINDING=bindings/hermes-mistral; PROVIDER_LABEL=Mistral ;;
  openrouter) BINDING=bindings/hermes-openrouter; PROVIDER_LABEL=OpenRouter ;;
  *) fail "--provider must be openai, anthropic, gemini, mistral or openrouter" ;;
esac
case "$BILLING" in
  api) [ -z "$CREDENTIAL_FILE" ] || fail "--credential-file is only for --billing subscription" ;;
  subscription)
    # Only OpenAI has a sanctioned plan-usage programme; Anthropic forbids subscription intermediation.
    [ "$PROVIDER" = openai ] || fail "--billing subscription is only available for --provider openai"
    BINDING=bindings/hermes-openai-subscription
    [ -n "$CREDENTIAL_FILE" ] || fail "--billing subscription requires --credential-file <path>"
    [ -f "$CREDENTIAL_FILE" ] && [ ! -L "$CREDENTIAL_FILE" ] || fail "the credential file must be a regular file"
    [ "$(stat -c %a "$CREDENTIAL_FILE")" = 600 ] || fail "the credential file must be mode 0600"
    [ -s "$HOST_ID_FILE" ] || fail "no server host id: run p19-hermes-host-id.sh first"
    ;;
  *) fail "--billing must be api or subscription" ;;
esac
[ "$(id -u)" -eq 0 ] || fail "run as root (sudo)"
[ -t 0 ] || fail "interactive terminal required (ssh -t)"
command -v jq >/dev/null || fail "jq is required"
trap 'unset BAO_ADMIN_TOKEN API_KEY' EXIT

curl -fsS --cacert "$BAO_CACERT" "${BAO_ADDR}/v1/sys/seal-status" | jq -e '.sealed == false' >/dev/null \
  || fail "OpenBao is sealed or unreachable; unseal it first"
bao_auth() { printf 'header = "X-Vault-Token: %s"\n' "$BAO_ADMIN_TOKEN"; }

# p19-hermes-admin-session.sh hands its session token over in BAO_ADMIN_TOKEN; otherwise ask for one.
if [ -z "${BAO_ADMIN_TOKEN:-}" ]; then
  read -rs -p "Short-lived OpenBao admin token: " BAO_ADMIN_TOKEN; echo >&2
fi
[ -n "$BAO_ADMIN_TOKEN" ] || fail "empty value refused"
STATUS="$(curl -s -o /dev/null -w '%{http_code}' --cacert "$BAO_CACERT" -K <(bao_auth) "${BAO_ADDR}/v1/godseye/metadata/${BINDING}")"
VERSION=0
case "$STATUS" in
  200)
    [ "$APPEND" = 1 ] \
      || fail "${BINDING} already exists; it is not overwritten (add --append to add this entry to it)"
    VERSION="$(curl -fsS --cacert "$BAO_CACERT" -K <(bao_auth) "${BAO_ADDR}/v1/godseye/metadata/${BINDING}" \
      | jq -er '.data.current_version | select(type == "number" and . > 0)')" \
      || fail "cannot read the current version of ${BINDING}"
    ;;
  404) ;;
  *) fail "cannot check ${BINDING} (HTTP ${STATUS}); is the token valid?" ;;
esac
SCOPE=environment
[ "$PLATFORM" = 0 ] || SCOPE=platform

# The current secret data (other entries' keys included) flows from curl into jq through a pipe only;
# with VERSION=0 there is nothing to read and the document starts empty.
current_data() {
  [ "$VERSION" -gt 0 ] || return 0
  curl -fsS --cacert "$BAO_CACERT" -K <(bao_auth) "${BAO_ADDR}/v1/godseye/data/${BINDING}" | jq -c '.data.data'
}
# Reads the new entry on stdin; refuses a second entry for the same project, environment, role and
# scope; keeps the document's other fields; writes with check-and-set on the version read.
APPEND_FILTER='. as $entry
  | (($current[0] // {}) | .document // "[]" | fromjson) as $cur
  | if ($cur | type) != "array" then error("the existing document is not an array") else . end
  | if ([$cur[] | select(.projectId == $entry.projectId and .environmentId == $entry.environmentId
        and .role == $entry.role and ((.scope // "environment") == ($entry.scope // "environment")))]
        | length) > 0
    then error("an entry for this project, environment, role and scope already exists") else . end
  | {options: {cas: $cas}, data: (($current[0] // {}) + {document: (($cur + [$entry]) | tojson)})}'
write_entry() { # stdin: the entry object
  jq -ce --argjson cas "$VERSION" --slurpfile current <(current_data) "$APPEND_FILTER" \
    | curl -fsS -o /dev/null --cacert "$BAO_CACERT" -K <(bao_auth) -X POST --data @- \
      "${BAO_ADDR}/v1/godseye/data/${BINDING}"
}

if [ "$BILLING" = subscription ]; then
  # jq reads the credential file itself; the entry goes on to write_entry on stdin. The filter refuses
  # extra or missing fields, a foreign host id and a credential without the plan-usage scope.
  jq -ce --arg p "$PROJECT" --arg e "$ENVIRONMENT" --arg r "$ROLE" --arg s "$SCOPE" --arg host "$(cat "$HOST_ID_FILE")" '
    if (type == "object") and (keys == ["clientId", "extAgentHostId", "refreshToken", "scopes", "subject"])
       and (.extAgentHostId == $host) and (.scopes | type == "array")
       and (.scopes | index("chatgpt.tokens.use.direct") != null)
       and (.refreshToken | type == "string" and test("^[!-~]{16,8192}$"))
    then {projectId: $p, environmentId: $e, role: $r, credential: .}
      + (if $s == "platform" then {scope: $s} else {} end)
    else error("credential file refused: wrong fields, host id or scope") end' "$CREDENTIAL_FILE" \
    | write_entry \
    || fail "the credential was refused or OpenBao refused the write"
  echo "[p19-binding] HERMES_BINDING_WRITTEN for openai subscription (${SCOPE}) at ${BINDING} (value not printed). Next: shred -u the copied credential file, sudo p19-activate-hermes.sh --reload-bindings, then revoke the admin token."
  exit 0
fi

read -rs -p "${PROVIDER_LABEL} API key (input hidden): " API_KEY; echo >&2
[[ "$API_KEY" =~ ^[[:graph:]]{16,1024}$ ]] || fail "the key must be 16-1024 printable characters without spaces"

# The key enters jq on stdin (printf is a shell builtin: no argv), and the request body on curl's stdin.
printf '%s' "$API_KEY" | jq -Rs --arg p "$PROJECT" --arg e "$ENVIRONMENT" --arg r "$ROLE" --arg s "$SCOPE" \
  '{projectId: $p, environmentId: $e, role: $r, apiKey: .} + (if $s == "platform" then {scope: $s} else {} end)' \
  | write_entry \
  || fail "OpenBao refused the write (an existing entry for this scope, or a concurrent edit)"
unset API_KEY
echo "[p19-binding] HERMES_BINDING_WRITTEN for ${PROVIDER} (${SCOPE}) at ${BINDING} (value not printed). Next: sudo p19-activate-hermes.sh --reload-bindings, then revoke the admin token."
