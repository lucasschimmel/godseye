#!/usr/bin/env bash
# P19 - OWNER-RUN, interactive, root on godseye-pro. One admin token for the whole Hermes activation:
#   ssh -t godseye-pro "sudo bash /opt/godseye/infra/dedicated-server/p19-hermes-admin-session.sh [--enable-tools]"
# or, when no admin token exists any more (OpenBao 2.7 has no unauthenticated generate-root):
#   ssh -t godseye-pro "sudo bash /opt/godseye/infra/dedicated-server/p13-openbao-recover-admin.sh --then-hermes [--enable-tools]"
#
# With one short-lived OpenBao admin token (handed over in BAO_ADMIN_TOKEN by the recovery script, or typed
# once at a silent prompt) it:
#   1. runs p19-activate-hermes.sh --refresh-policy (dedicated read-only renderer AppRole), passing
#      --enable-tools / --disable-tools through;
#   2. offers to write provider bindings (p19-hermes-binding-write.sh, the key at its own silent prompt),
#      as many as wanted, then re-runs p19-activate-hermes.sh --reload-bindings so the renderer and the control API pick them up;
#   3. revokes the admin token and proves OpenBao now refuses it, even when a step fails.
# It never creates the older broad renderer AppRole (p12-openbao-owner-setup.sh): use it instead of
# p13-openbao-owner-session.sh for Hermes. Nothing secret is printed, logged or passed as an argument.
set -euo pipefail
umask 077

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BAO_ADDR="${GODSEYE_BAO_ADDR:-https://127.0.0.1:8200}"
BAO_CACERT="${GODSEYE_BAO_CACERT:-/etc/openbao/bao.crt}"
fail() { echo "[p19-admin] $*" >&2; exit 1; }

ACTIVATION_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --enable-tools|--disable-tools) ACTIVATION_ARGS+=("$arg") ;;
    *) echo "usage: $0 [--enable-tools|--disable-tools]" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || fail "run as root (sudo)"
[ -t 0 ] || fail "interactive terminal required (ssh -t)"
command -v jq >/dev/null || fail "jq is required"
curl -fsS --cacert "$BAO_CACERT" "${BAO_ADDR}/v1/sys/seal-status" | jq -e '.sealed == false' >/dev/null \
  || fail "OpenBao is sealed or unreachable; unseal it first"

if [ -z "${BAO_ADMIN_TOKEN:-}" ]; then
  read -rs -p "Short-lived OpenBao admin token: " BAO_ADMIN_TOKEN; echo >&2
fi
[ -n "$BAO_ADMIN_TOKEN" ] || fail "empty value refused"

token_config() { printf 'header = "X-Vault-Token: %s"\n' "$BAO_ADMIN_TOKEN"; }
lookup_code() { curl -s -o /dev/null -w '%{http_code}' --cacert "$BAO_CACERT" -K <(token_config) "${BAO_ADDR}/v1/auth/token/lookup-self"; }
revoke_token() {
  [ -n "${BAO_ADMIN_TOKEN:-}" ] || return 0
  if [ "$(lookup_code)" = 200 ]; then
    echo '{}' | curl -fsS --cacert "$BAO_CACERT" -K <(token_config) -X POST --data @- "${BAO_ADDR}/v1/auth/token/revoke-self" >/dev/null || true
  fi
  if [ "$(lookup_code)" = 200 ]; then echo "WARNING: the admin token still works; revoke it manually." >&2; else echo "ADMIN_TOKEN_REVOKED_AND_VERIFIED"; fi
  unset BAO_ADMIN_TOKEN
}

[ "$(lookup_code)" = 200 ] || { unset BAO_ADMIN_TOKEN; fail "OpenBao refuses that token (revoked or mistyped). Nothing was changed."; }
trap revoke_token EXIT
export BAO_ADMIN_TOKEN

echo "== 1/3 Hermes activation with the dedicated renderer policy =="
bash "$DIR/p19-activate-hermes.sh" --refresh-policy "${ACTIVATION_ARGS[@]}"

echo "== 2/3 provider bindings (optional) =="
WRITTEN=0
while true; do
  read -r -p "Provider binding to write (openai, anthropic, gemini, mistral, openrouter; empty to finish): " PROVIDER
  [ -n "$PROVIDER" ] || break
  read -r -p "Project id (uuid): " PROJECT
  read -r -p "Environment id (uuid): " ENVIRONMENT
  read -r -p "Role (operations, security, research-marketing): " ROLE
  # ADR-028: a platform key serves only "all projects" conversations; the ids above are its anchor.
  read -r -p "Scope (environment, platform) [environment]: " SCOPE
  SCOPE_ARGS=()
  case "${SCOPE:-environment}" in
    environment) ;;
    platform) SCOPE_ARGS=(--platform) ;;
    *) echo "[p19-admin] scope must be environment or platform; skipped" >&2; continue ;;
  esac
  # --append adds to the provider's existing document (create when absent); duplicates are refused.
  if bash "$DIR/p19-hermes-binding-write.sh" --provider "$PROVIDER" --project "$PROJECT" \
    --environment "$ENVIRONMENT" --role "$ROLE" "${SCOPE_ARGS[@]}" --append; then
    WRITTEN=$((WRITTEN + 1))
  else
    echo "[p19-admin] that binding was not written; the session goes on" >&2
  fi
done

if [ "$WRITTEN" -gt 0 ]; then
  echo "== 3/3 reload the bindings ($WRITTEN written) =="
  bash "$DIR/p19-activate-hermes.sh" --reload-bindings
else
  echo "== 3/3 no binding written; nothing to reload =="
fi
echo "HERMES_ADMIN_SESSION_DONE"
