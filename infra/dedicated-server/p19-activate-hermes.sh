#!/usr/bin/env bash
# P19 - root on godseye-pro, idempotent: activates Hermes on the server (plan section 10, milestone M0).
#   sudo /opt/godseye/infra/dedicated-server/p19-activate-hermes.sh --check          report only, change nothing
#   ssh -t godseye-pro sudo /opt/godseye/infra/dedicated-server/p19-activate-hermes.sh [--enable-tools|--disable-tools] [--refresh-policy]
#   sudo /opt/godseye/infra/dedicated-server/p19-activate-hermes.sh --reload-bindings   after writing a binding
#
# Every step checks the current state first, acts only when needed and prints what it did:
#   1. guard: pro VM, root, deployed checkout is `main` at origin/main with no tracked change;
#   2. installers as the service user: runsc:install, hermes:install, hermes:runtime:install,
#      hermes:tools:install (native Linux path, no WSL);
#   3. `loginctl enable-linger` for the service user (keeps user@<uid>.service and its delegated cgroup);
#   4. renderer, readiness units and the control API drop-in rendered from templates/ (@@WORKSPACE@@,
#      OpenBao address, service uid), enabled at boot;
#   5. a DEDICATED read-only renderer AppRole: policy godseye-hermes-bindings-render (read bindings/hermes,
#      bindings/hermes-<provider> and bindings/coding only, never the control API's AppRole); needs a
#      short-lived OpenBao admin token at a silent prompt only when the check fails or --refresh-policy
#      reinstalls the policy (needed once when it predates the per-provider bindings of ADR-026);
#   6. bindings/hermes (OpenAI) and the optional bindings/hermes-<provider> presence (metadata only, the
#      value is never read); when absent, prints the owner command (p19-hermes-binding-write.sh
#      [--provider ...], masked prompt) - this script never accepts a key;
#   7. optional GODSEYE_HERMES_TOOLS_ENABLED drop-in (--enable-tools / --disable-tools; default unchanged);
#   8. restart renderer + control API, poll health, print the owner's next manual checks.
# Nothing secret is read into output, argv or logs. Runbook: docs/operations/hermes-activation.md.
set -euo pipefail
umask 022

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATES="${HERE}/templates"
WORKSPACE="${GODSEYE_WORKSPACE:-/opt/godseye}"
SERVICE_USER="${GODSEYE_SERVICE_USER:-godseye}"
PRO_HOSTNAME="${GODSEYE_PRO_HOSTNAME:-godseye-pro}"
PRO_ADDRESS="${GODSEYE_PRO_ADDRESS:-10.20.1.10}"
BAO_ADDR="${GODSEYE_BAO_ADDR:-https://127.0.0.1:8200}"
BAO_CACERT="${GODSEYE_BAO_CACERT:-/etc/openbao/bao.crt}"
DEPLOY_REF="${GODSEYE_DEPLOY_REF:-main}"
API_HEALTH="http://127.0.0.1:4301/api/v1/health"
UNIT_DIR=/etc/systemd/system
DROPIN_DIR="${UNIT_DIR}/godseye-control-api.service.d"
LIBEXEC=/usr/local/libexec/godseye
ROLE_ID_FILE=/etc/godseye/openbao-role-id
SECRET_ID_FILE=/etc/godseye/openbao-secret-id
RENDER_ROLE=godseye-bindings-render
RENDER_POLICY=godseye-hermes-bindings-render
CONTROL_API=godseye-control-api.service
RENDERER=godseye-bindings-render.service
READY_UNITS=(godseye-hermes-gateway-ready.service godseye-hermes-tools-ready.service)

HERMES_PROVIDERS=(anthropic gemini mistral openrouter)
CHECK=0 TOOLS=unchanged CHANGED=0 RENDER_CHANGED=0 REFRESH_POLICY=0 PENDING=()
for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    --enable-tools) TOOLS=enable ;;
    --disable-tools) TOOLS=disable ;;
    --refresh-policy) REFRESH_POLICY=1 ;;
    # A binding written since the last render is only picked up by a renderer restart, and the renderer
    # restarts on its own only when its files or credentials change.
    --reload-bindings) RENDER_CHANGED=1 ;;
    *) echo "usage: $0 [--check] [--enable-tools|--disable-tools] [--refresh-policy] [--reload-bindings]" >&2; exit 2 ;;
  esac
done

log() { echo "[p19-hermes] $*"; }
fail() { echo "[p19-hermes] REFUSED: $*" >&2; exit 1; }
pending() { PENDING+=("$*"); log "PENDING: $*"; }
act() { [ "$CHECK" = 0 ]; }
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"; unset BAO_ADMIN_TOKEN RENDER_TOKEN' EXIT

step_guard() {
  [ "$(id -u)" -eq 0 ] || fail "run as root (sudo)"
  [ "$(hostname -s)" = "$PRO_HOSTNAME" ] || fail "this is not ${PRO_HOSTNAME}"
  ip -4 -o addr show | grep -qF " ${PRO_ADDRESS}/" || fail "${PRO_ADDRESS} is not configured here (not the pro VM)"
  for tool in jq curl git systemctl loginctl systemd-run cmp; do
    command -v "$tool" >/dev/null || fail "$tool is required"
  done
  id "$SERVICE_USER" >/dev/null 2>&1 || fail "service user ${SERVICE_USER} is missing"
  SERVICE_UID="$(id -u "$SERVICE_USER")"
  [ "$SERVICE_UID" -gt 0 ] || fail "the service user must be unprivileged"
  # Production is deployed only from main: refuse any other ref, branch, commit or local change.
  [ "$DEPLOY_REF" = main ] || fail "GODSEYE_DEPLOY_REF=${DEPLOY_REF}; activation runs only on a main deploy"
  local g=(git -c "safe.directory=${WORKSPACE}" -C "$WORKSPACE")
  [ "$("${g[@]}" symbolic-ref --short -q HEAD || true)" = main ] || fail "${WORKSPACE} is not on branch main"
  [ "$("${g[@]}" rev-parse HEAD)" = "$("${g[@]}" rev-parse refs/remotes/origin/main)" ] \
    || fail "${WORKSPACE} HEAD differs from origin/main (deploy main with p07-deploy-platform.sh first)"
  "${g[@]}" diff --quiet HEAD -- || fail "${WORKSPACE} has tracked local changes"
  log "guard: ${PRO_HOSTNAME}, service uid ${SERVICE_UID}, main at $("${g[@]}" rev-parse --short HEAD)"
}

as_service() { # Runs a repository script as the service user with a minimal environment.
  systemd-run --quiet --wait --pipe --collect \
    -p "User=${SERVICE_USER}" -p "Group=${SERVICE_USER}" -p "WorkingDirectory=${WORKSPACE}" \
    -p "Environment=PATH=/usr/local/bin:/usr/bin:/bin" -p "Environment=HOME=$(getent passwd "$SERVICE_USER" | cut -d: -f6)" \
    -p "Environment=LANG=C.UTF-8" /usr/local/bin/bun run --silent "$@"
}

step_installers() {
  local status
  status="$(as_service hermes:install status 2>/dev/null | jq -r '.status // "unknown"' 2>/dev/null || echo unknown)"
  log "hermes install status: ${status}"
  if ! act; then
    log "check: installers are verify-or-install; apply mode re-runs runsc, runtime and tools installers"
    return
  fi
  # Each installer verifies pinned digests and refuses partial or modified state; re-running is safe.
  as_service runsc:install >/dev/null || fail "runsc:install failed (egress to its pinned hosts?)"
  log "runsc assets verified"
  if [ "$status" != installed ]; then
    as_service hermes:install install >/dev/null || fail "hermes:install failed"
    log "hermes installed"
  fi
  as_service hermes:runtime:install >/dev/null || fail "hermes:runtime:install failed"
  log "hermes runtime verified"
  as_service hermes:tools:install >/dev/null || fail "hermes:tools:install failed"
  log "hermes tools rootfs verified (native Linux)"
}

step_linger() {
  if [ "$(loginctl show-user "$SERVICE_USER" -p Linger --value 2>/dev/null || echo no)" = yes ]; then
    log "ok: linger already enabled for ${SERVICE_USER}"
  elif act; then
    loginctl enable-linger "$SERVICE_USER"; log "enabled linger for ${SERVICE_USER}"
  else pending "linger is not enabled for ${SERVICE_USER}"; fi
  if act; then
    for _ in $(seq 1 30); do systemctl is-active --quiet "user@${SERVICE_UID}.service" && break; sleep 1; done
    systemctl is-active --quiet "user@${SERVICE_UID}.service" || fail "user@${SERVICE_UID}.service is not active"
    log "user@${SERVICE_UID}.service active"
  fi
}

# place <rendered file> <target> <mode>: installs only when the content differs.
place() {
  if [ -f "$2" ] && cmp -s "$1" "$2"; then log "ok: $2 is current"; return; fi
  if ! act; then pending "$2 differs from the template"; return; fi
  install -d -m 0755 "$(dirname "$2")"
  install -m "$3" "$1" "$2"
  CHANGED=1
  case "$2" in *render-bindings*|*bindings-render*) RENDER_CHANGED=1 ;; esac
  log "installed $2"
}

step_units() {
  local work="${WORK}/units"
  mkdir -p "$work"
  local uid_subst=(-e "s#user@1000\\.service#user@${SERVICE_UID}.service#g" -e "s#/run/user/1000#/run/user/${SERVICE_UID}#g")
  cp "${TEMPLATES}/render-bindings.sh.tmpl" "${work}/render-bindings.sh"
  sed -e "s#@@OPENBAO_ADDR@@#${BAO_ADDR}#" -e "s#@@OPENBAO_CACERT@@#${BAO_CACERT}#" \
    "${TEMPLATES}/godseye-bindings-render.service.tmpl" >"${work}/render.service"
  for unit in "${READY_UNITS[@]}"; do
    sed -e "s#@@WORKSPACE@@#${WORKSPACE}#g" "${uid_subst[@]}" "${TEMPLATES}/${unit}.tmpl" >"${work}/${unit}"
  done
  cp "${TEMPLATES}/godseye-control-api-hermes.conf.tmpl" "${work}/hermes-coding.conf"
  ! grep -q '@@' "${work}"/* || fail "a template placeholder was left unrendered"
  place "${work}/render-bindings.sh" "${LIBEXEC}/render-bindings.sh" 0755
  place "${work}/render.service" "${UNIT_DIR}/${RENDERER}" 0644
  for unit in "${READY_UNITS[@]}"; do place "${work}/${unit}" "${UNIT_DIR}/${unit}" 0644; done
  place "${work}/hermes-coding.conf" "${DROPIN_DIR}/hermes-coding.conf" 0644
  if act; then
    [ "$CHANGED" = 0 ] || systemctl daemon-reload
    for unit in "$RENDERER" "${READY_UNITS[@]}"; do
      systemctl is-enabled --quiet "$unit" 2>/dev/null || { systemctl enable "$unit" >/dev/null; log "enabled ${unit} at boot"; }
    done
  fi
}

bao_unsealed() { curl -fsS --cacert "$BAO_CACERT" "${BAO_ADDR}/v1/sys/seal-status" | jq -e '.sealed == false' >/dev/null; }
token_header() { printf 'header = "X-Vault-Token: %s"\n' "$1"; }

# Logs in with the renderer's own AppRole files (values go file -> jq -> curl stdin, never argv).
# The policies are read from the login response: the renderer token has no default policy,
# so it cannot call auth/token/lookup-self (HTTP 403).
renderer_login() {
  RENDER_TOKEN=""
  RENDER_POLICIES=""
  [ -s "$ROLE_ID_FILE" ] && [ -s "$SECRET_ID_FILE" ] || return 1
  local auth
  auth="$(jq -n --rawfile r "$ROLE_ID_FILE" --rawfile s "$SECRET_ID_FILE" \
      '{role_id: ($r | rtrimstr("\n")), secret_id: ($s | rtrimstr("\n"))}' \
    | curl -fsS --cacert "$BAO_CACERT" -X POST --data @- "${BAO_ADDR}/v1/auth/approle/login" \
    | jq -c '.auth // empty')" || return 1
  [ -n "$auth" ] || return 1
  RENDER_TOKEN="$(jq -r '.client_token // empty' <<<"$auth")"
  RENDER_POLICIES="$(jq -c '{token: ((.token_policies // []) | sort), identity: (.identity_policies // [])}' <<<"$auth")"
  [ -n "$RENDER_TOKEN" ]
}

renderer_is_dedicated() {
  renderer_login || return 1
  jq -e --arg p "$RENDER_POLICY" '.token == [$p] and (.identity | length) == 0' <<<"$RENDER_POLICIES" >/dev/null
}

admin_send() { curl -fsS --cacert "$BAO_CACERT" -K <(token_header "$BAO_ADMIN_TOKEN") -X "$1" --data @- "${BAO_ADDR}/v1/$2"; }
admin_get() { curl -fsS --cacert "$BAO_CACERT" -K <(token_header "$BAO_ADMIN_TOKEN") "${BAO_ADDR}/v1/$1"; }

# write_credential <file> <group> <mode>: stdin -> atomic root-owned file; the value is never printed.
write_credential() { (umask 077; cat >"$1.new"); chown "root:$2" "$1.new"; chmod "$3" "$1.new"; mv -f "$1.new" "$1"; }

provision_renderer_role() {
  local login_ok=$1
  if [ -z "${BAO_ADMIN_TOKEN:-}" ]; then
    [ -t 0 ] || fail "a short-lived OpenBao admin token is needed: rerun with ssh -t"
    read -rs -p "Short-lived OpenBao admin token (for the renderer AppRole): " BAO_ADMIN_TOKEN; echo >&2
  fi
  [ -n "$BAO_ADMIN_TOKEN" ] || fail "empty value refused"
  admin_get sys/auth | jq -e 'has("approle/")' >/dev/null || fail "the approle auth method is not enabled"
  jq -n --rawfile p "${TEMPLATES}/${RENDER_POLICY}.hcl" '{policy: $p}' | admin_send PUT "sys/policies/acl/${RENDER_POLICY}" >/dev/null
  jq -n --arg p "$RENDER_POLICY" '{token_policies: [$p], token_no_default_policy: true, token_ttl: "5m",
      token_max_ttl: "10m", secret_id_bound_cidrs: ["127.0.0.1/32"], token_bound_cidrs: ["127.0.0.1/32"]}' \
    | admin_send POST "auth/approle/role/${RENDER_ROLE}" >/dev/null
  log "policy ${RENDER_POLICY} and AppRole ${RENDER_ROLE} written (read bindings/hermes, bindings/hermes-<provider> + bindings/coding only)"
  install -d -m 0755 /etc/godseye
  # A role-id that changes (e.g. the files held the control API's AppRole) also needs a new secret-id.
  admin_get "auth/approle/role/${RENDER_ROLE}/role-id" | jq -jr '.data.role_id // empty' >"${WORK}/role-id"
  [ -s "${WORK}/role-id" ] || fail "could not read the renderer role-id"
  if ! cmp -s "${WORK}/role-id" "$ROLE_ID_FILE"; then
    write_credential "$ROLE_ID_FILE" "$SERVICE_USER" 0640 <"${WORK}/role-id"
    login_ok=0
    log "renderer role-id file now points at ${RENDER_ROLE}"
  fi
  if [ "$login_ok" = 0 ]; then
    echo '{}' | admin_send POST "auth/approle/role/${RENDER_ROLE}/secret-id" | jq -jr '.data.secret_id // empty' \
      | write_credential "$SECRET_ID_FILE" root 0600
    log "new renderer secret-id written to ${SECRET_ID_FILE} (value not printed)"
  fi
  RENDER_CHANGED=1
}

step_approle() {
  bao_unsealed || fail "OpenBao is sealed or unreachable; unseal it first (exit 75)"
  if [ "$REFRESH_POLICY" = 0 ] && renderer_is_dedicated; then log "ok: renderer uses its own AppRole with only ${RENDER_POLICY}"; return; fi
  local login_ok=0; [ -n "${RENDER_TOKEN:-}" ] && login_ok=1
  if ! act; then
    pending "renderer AppRole is not the dedicated read-only one (login ok=${login_ok}); apply mode will fix it with an admin token"
    return
  fi
  provision_renderer_role "$login_ok"
  renderer_is_dedicated || fail "the renderer credential still does not carry exactly ${RENDER_POLICY}"
  log "verified: renderer token policies = [${RENDER_POLICY}]"
  ADMIN_USED=1
}

binding_status() { # <kv path>: HTTP status of its metadata (presence only; the value is never read)
  curl -s -o /dev/null -w '%{http_code}' --cacert "$BAO_CACERT" -K <(token_header "$RENDER_TOKEN") \
    "${BAO_ADDR}/v1/godseye/metadata/$1"
}

step_binding() {
  local code provider
  if [ -z "${RENDER_TOKEN:-}" ]; then pending "cannot check bindings/hermes without the renderer AppRole"; return; fi
  code="$(binding_status bindings/hermes)"
  case "$code" in
    200) log "ok: bindings/hermes (openai) exists in OpenBao (presence only; value not read)" ;;
    404)
      pending "bindings/hermes is absent. The OWNER writes it (masked prompts, no key argument):"
      echo "    ssh -t ${PRO_HOSTNAME} sudo bash ${HERE}/p19-hermes-binding-write.sh --project <project uuid> --environment <environment uuid> --role operations"
      ;;
    *) pending "bindings/hermes presence unknown (HTTP ${code})" ;;
  esac
  # Other providers and the OpenAI subscription are optional: absent means only that one stays unavailable.
  for provider in "${HERMES_PROVIDERS[@]}" openai-subscription; do
    code="$(binding_status "bindings/hermes-${provider}")"
    hint="--provider ${provider}"
    [ "$provider" != openai-subscription ] || hint="--billing subscription --credential-file <path>"
    case "$code" in
      200) log "ok: bindings/hermes-${provider} exists in OpenBao (presence only; value not read)" ;;
      404) log "optional: bindings/hermes-${provider} is not bound (p19-hermes-binding-write.sh ${hint})" ;;
      403) pending "the renderer policy cannot read bindings/hermes-${provider}: rerun with --refresh-policy (admin token)" ;;
      *) pending "bindings/hermes-${provider} presence unknown (HTTP ${code})" ;;
    esac
  done
}

step_tools() {
  local file="${DROPIN_DIR}/hermes-tools.conf"
  case "$TOOLS" in
    unchanged) log "tools: $([ -f "$file" ] && echo enabled || echo disabled) (unchanged; --enable-tools to opt in)" ;;
    enable)
      if [ -f "$file" ] && grep -qx 'Environment=GODSEYE_HERMES_TOOLS_ENABLED=true' "$file"; then log "ok: tools already enabled"
      elif act; then
        install -d -m 0755 "$DROPIN_DIR"
        printf '# Owner opt-in written by p19-activate-hermes.sh --enable-tools\n[Service]\nEnvironment=GODSEYE_HERMES_TOOLS_ENABLED=true\n' >"$file"
        chmod 0644 "$file"; CHANGED=1; log "enabled GODSEYE_HERMES_TOOLS_ENABLED"
      else pending "tools would be enabled"; fi ;;
    disable)
      if [ ! -f "$file" ]; then log "ok: tools already disabled"
      elif act; then rm -f "$file"; CHANGED=1; log "removed the tools opt-in"
      else pending "tools would be disabled"; fi ;;
  esac
}

step_restart() {
  if ! act; then
    log "renderer: $(systemctl is-active "$RENDERER" 2>/dev/null || true); control API: $(systemctl is-active "$CONTROL_API" 2>/dev/null || true)"
    curl -fsS --max-time 5 "$API_HEALTH" | jq -c . 2>/dev/null || log "health endpoint not answering"
    return
  fi
  [ "$CHANGED" = 0 ] || systemctl daemon-reload
  if [ "$RENDER_CHANGED" = 1 ] || ! systemctl is-active --quiet "$RENDERER"; then
    systemctl restart "$RENDERER" || fail "renderer failed; see journalctl -u ${RENDERER}"
    log "renderer restarted: $(find /run/godseye-bindings -maxdepth 1 -type f -printf '%f ' 2>/dev/null || true)"
  fi
  systemctl restart "${READY_UNITS[@]}" || log "a readiness gate is not ready yet (Hermes degrades, owner admin unaffected)"
  systemctl restart "$CONTROL_API"
  for _ in $(seq 1 45); do
    curl -fsS --max-time 3 "$API_HEALTH" 2>/dev/null | jq -e '.status == "ok"' >/dev/null && break
    sleep 2
  done
  curl -fsS --max-time 3 "$API_HEALTH" | jq -e '.status == "ok"' >/dev/null || fail "control API health is not ok after restart (rollback: docs/operations/hermes-activation.md)"
  systemctl show "$CONTROL_API" -p DropInPaths --value | grep -q hermes-coding.conf || fail "the control API did not load hermes-coding.conf"
  log "control API healthy with the Hermes drop-in"
}

next_checks() {
  echo
  log "OWNER NEXT CHECKS (manual):"
  echo "  1. Console > Agent Center: the Hermes provider shows available for the bound scope."
  echo "  2. First real call: one task with the smallest budget on a priced provider/model (default openai/gpt-6-luna); confirm the usage ledger entry."
  echo "  3. PC-off proof (F22): start a task, shut the workstation down, check its result later."
  [ "${ADMIN_USED:-0}" = 0 ] || echo "  4. Revoke the admin token now: sudo ${HERE}/p13-openbao-controller-identity.sh revoke-admin"
  if [ "${#PENDING[@]}" -gt 0 ]; then log "${#PENDING[@]} item(s) pending - see PENDING lines above"; fi
}

log "mode: $([ "$CHECK" = 1 ] && echo 'check (no change)' || echo apply)"
step_guard
step_installers
step_linger
step_units
step_approle
step_binding
step_tools
step_restart
next_checks
log "HERMES_ACTIVATION_$([ "$CHECK" = 1 ] && echo CHECKED || echo APPLIED)"
