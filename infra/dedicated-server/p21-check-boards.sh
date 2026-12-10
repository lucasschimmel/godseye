#!/usr/bin/env bash
# P21: post-deploy check of hosted Boards (run as root on godseye-pro). Prepared 2026-12-10, not yet executed.
#
#   bash p21-check-boards.sh            run every check through the real edge and certificate
#   bash p21-check-boards.sh --enroll   once, while p21-boards-signup-window.sh has sign-up open: create
#                                       the check account and its fixture board, store them in ${CHECK_FILE}
#
# Checks: services and their user; loopback answer and host allow-list; HTTPS with a verified certificate
# through the edge listener of the chosen exposure; the other listener does not serve Boards; the sign-up
# policy; sign-in and session for the check account; the live event stream opens through the edge with
# `text/event-stream` and delivers its first event without buffering; an anonymous stream is refused; a
# recent logical dump exists. Board creation and sharing through the UI are checked by the browser journey
# `bun run test:e2e:boards-hosted` from a WireGuard workstation (docs/operations/boards-hosting.md).
#
# The check password lives only in ${CHECK_FILE} (0600 root), reaches curl on stdin, and is never printed.
# Exit status: 0 all checks passed, 1 a check failed, 2 the check account is not enrolled yet.
set -euo pipefail

BOARDS_HOSTNAME="${BOARDS_HOSTNAME:-boards.godseye.lucasschimmel.fr}"
BOARDS_EXPOSURE="${BOARDS_EXPOSURE:-private}"
BOARDS_PORT="${BOARDS_PORT:-4500}"
PRIVATE_BIND="${GODSEYE_WG_BIND:-10.20.1.11}"     # the console's private address (A record target)
PUBLIC_BIND="${GODSEYE_PUBLIC_BIND:-10.20.1.10}"
PUBLIC_BIND6="${GODSEYE_PUBLIC_BIND6-2a01:4f9:3080:344e::100}"
ENV_FILE="${BOARDS_ENV_FILE:-/etc/godseye/boards.env}"
CHECK_FILE="${BOARDS_CHECK_FILE:-/etc/godseye/boards-check.env}"
DB_NAME="${BOARDS_DB_NAME:-godseye_boards}"
DB_PORT="${BOARDS_DB_PORT:-5432}"
DUMP_DIR="${BOARDS_DUMP_DIR:-/var/backups/godseye-boards}"
STREAM_SECONDS="${BOARDS_CHECK_STREAM_SECONDS:-5}"
ORIGIN="https://${BOARDS_HOSTNAME}"

[ "$(id -u)" = 0 ] || { echo "must run as root" >&2; exit 77; }
case "${BOARDS_EXPOSURE}" in
  private) SERVED="${PRIVATE_BIND}"; NOT_SERVED="${PUBLIC_BIND}" ;;
  public)  SERVED="${PUBLIC_BIND}";  NOT_SERVED="${PRIVATE_BIND}" ;;
  *) echo "BOARDS_EXPOSURE must be private or public" >&2; exit 64 ;;
esac

WORK="$(mktemp -d)"
chmod 0700 "${WORK}"
trap 'rm -rf "${WORK}"' EXIT
JAR="${WORK}/cookies"
FAILED=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILED=1; }
# Every edge request goes to the listener address of the chosen exposure, with the real hostname (SNI,
# certificate verification) and no DNS dependency on the guest.
edge() { curl -sS --max-time 15 --resolve "${BOARDS_HOSTNAME}:443:$1" "${@:2}"; }
json_field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=process.argv[1].split(".").reduce((o,k)=>o?.[k],JSON.parse(s||"{}"));process.stdout.write(v==null?"":String(v))})' "$1"; }

# --- enrollment ---------------------------------------------------------------------------------------------
if [ "${1:-}" = "--enroll" ]; then
  grep -qx 'BOARDS_ALLOW_SIGNUP=true' "${ENV_FILE}" \
    || { echo "Sign-up is closed: run p21-boards-signup-window.sh open 10 first" >&2; exit 1; }
  [ ! -f "${CHECK_FILE}" ] || { echo "${CHECK_FILE} already exists" >&2; exit 1; }
  EMAIL="boards-check@${BOARDS_HOSTNAME}"
  PASSWORD="$(openssl rand -hex 24)"
  printf '{"name":"Godseye check","email":"%s","password":"%s"}' "${EMAIL}" "${PASSWORD}" \
    | edge "${SERVED}" -o "${WORK}/signup.json" -w '%{http_code}' -H "Origin: ${ORIGIN}" \
      -H 'content-type: application/json' --data-binary @- "${ORIGIN}/api/auth/sign-up/email" >"${WORK}/code"
  [ "$(cat "${WORK}/code")" = 200 ] || { echo "sign-up failed (HTTP $(cat "${WORK}/code"))" >&2; exit 1; }
  USER_ID="$(json_field user.id <"${WORK}/signup.json")"
  [[ "${USER_ID}" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "unexpected sign-up answer" >&2; exit 1; }
  # Fixture board for the stream probe, inserted like boards-service createBoard (owner membership).
  # Creating boards through the UI is the browser journey's job, not this probe's.
  BOARD_ID="$(su - postgres -c "psql -p ${DB_PORT} -d ${DB_NAME} -v ON_ERROR_STOP=1 -qtA" <<SQL
WITH board AS (
  INSERT INTO boards(id, name, owner_id, scene, revision, created_at, updated_at)
  VALUES (gen_random_uuid()::text, 'godseye-check', '${USER_ID}', '{"elements":[],"appState":{}}', 0, now(), now())
  RETURNING id
)
INSERT INTO board_members(board_id, user_id, role, created_at)
SELECT id, '${USER_ID}', 'owner', now() FROM board RETURNING board_id;
SQL
)"
  umask 077
  printf 'BOARDS_CHECK_EMAIL=%s\nBOARDS_CHECK_PASSWORD=%s\nBOARDS_CHECK_BOARD_ID=%s\n' \
    "${EMAIL}" "${PASSWORD}" "${BOARD_ID}" >"${CHECK_FILE}"
  chmod 0600 "${CHECK_FILE}"
  unset PASSWORD
  echo "Enrolled ${EMAIL} with fixture board ${BOARD_ID}. Close the window: p21-boards-signup-window.sh close"
  exit 0
fi

# --- services -----------------------------------------------------------------------------------------------
for unit in godseye-boards.service "godseye-edge-forward-${BOARDS_PORT}.socket" godseye-boards-dump.timer; do
  if systemctl is-active --quiet "$unit"; then pass "$unit active"; else fail "$unit not active"; fi
done
USER_NAME="$(systemctl show -p User --value godseye-boards.service)"
[ "${USER_NAME}" = godseye-boards ] && pass "service runs as godseye-boards" || fail "service user is '${USER_NAME}'"
[ "$(stat -c '%a %U' "${ENV_FILE}")" = "600 root" ] && pass "${ENV_FILE} is 0600 root" || fail "${ENV_FILE} permissions"
grep -qx 'NODE_ENV=production' "${ENV_FILE}" && pass "NODE_ENV=production" || fail "NODE_ENV is not production"

# --- loopback and host allow-list ---------------------------------------------------------------------------
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: ${BOARDS_HOSTNAME}" "http://127.0.0.1:${BOARDS_PORT}/login" || true)"
[ "$code" = 200 ] && pass "loopback /login 200" || fail "loopback /login HTTP ${code}"
code="$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: unknown.invalid' "http://127.0.0.1:${BOARDS_PORT}/login" || true)"
[ "$code" = 403 ] && pass "unknown Host refused (403)" || fail "unknown Host answered HTTP ${code}"

# --- HTTPS through the edge ---------------------------------------------------------------------------------
if edge "${SERVED}" -o /dev/null -D "${WORK}/login.h" -w '%{http_code} %{ssl_verify_result}' "${ORIGIN}/login" >"${WORK}/code"; then
  [ "$(cat "${WORK}/code")" = "200 0" ] && pass "HTTPS ${ORIGIN}/login via ${SERVED}: 200, certificate verified" \
    || fail "HTTPS via ${SERVED}: $(cat "${WORK}/code")"
  grep -qi '^strict-transport-security:' "${WORK}/login.h" && pass "HSTS header present" || fail "HSTS header missing"
else
  fail "HTTPS via ${SERVED}: TLS or connection failure"
fi
if [ "${BOARDS_EXPOSURE}" = public ] && [ -n "${PUBLIC_BIND6}" ]; then
  code="$(edge "[${PUBLIC_BIND6}]" -o /dev/null -w '%{http_code}' "${ORIGIN}/login" || true)"
  [ "$code" = 200 ] && pass "HTTPS over IPv6 [${PUBLIC_BIND6}]: 200" || fail "HTTPS over IPv6: HTTP ${code}"
fi
# The other listener must not serve Boards: a TLS failure (no certificate) or a 404 is expected.
code="$(edge "${NOT_SERVED}" -o /dev/null -w '%{http_code}' "${ORIGIN}/login" 2>/dev/null || true)"
case "$code" in
  200|30?) fail "Boards is also served via ${NOT_SERVED} (HTTP ${code})" ;;
  *) pass "Boards not served via ${NOT_SERVED} (${code:-no TLS})" ;;
esac

# --- sign-up policy -----------------------------------------------------------------------------------------
if grep -qx 'BOARDS_ALLOW_SIGNUP=false' "${ENV_FILE}"; then
  code="$(printf '{"name":"Probe","email":"probe-%s@example.invalid","password":"%s"}' "$(openssl rand -hex 4)" "$(openssl rand -hex 16)" \
    | edge "${SERVED}" -o /dev/null -w '%{http_code}' -H "Origin: ${ORIGIN}" -H 'content-type: application/json' \
      --data-binary @- "${ORIGIN}/api/auth/sign-up/email" || true)"
  [ "$code" != 200 ] && pass "self-registration refused (HTTP ${code})" || fail "self-registration accepted while disabled"
else
  echo "WARN  sign-up is OPEN (BOARDS_ALLOW_SIGNUP=true): close it with p21-boards-signup-window.sh close"
fi

# --- sign-in, session, live stream --------------------------------------------------------------------------
if [ ! -f "${CHECK_FILE}" ]; then
  echo "SKIP  sign-in and live stream: no check account (open a window, then run $0 --enroll)"
  [ "${FAILED}" = 0 ] && exit 2 || exit 1
fi
CHECK_EMAIL="$(grep -m1 '^BOARDS_CHECK_EMAIL=' "${CHECK_FILE}" | cut -d= -f2-)"
CHECK_BOARD="$(grep -m1 '^BOARDS_CHECK_BOARD_ID=' "${CHECK_FILE}" | cut -d= -f2-)"
code="$(printf '{"email":"%s","password":"%s"}' "${CHECK_EMAIL}" "$(grep -m1 '^BOARDS_CHECK_PASSWORD=' "${CHECK_FILE}" | cut -d= -f2-)" \
  | edge "${SERVED}" -c "${JAR}" -o /dev/null -w '%{http_code}' -H "Origin: ${ORIGIN}" -H 'content-type: application/json' \
    --data-binary @- "${ORIGIN}/api/auth/sign-in/email" || true)"
[ "$code" = 200 ] && pass "sign-in ${CHECK_EMAIL}" || fail "sign-in HTTP ${code}"
SESSION_EMAIL="$(edge "${SERVED}" -b "${JAR}" "${ORIGIN}/api/auth/get-session" | json_field user.email || true)"
[ "${SESSION_EMAIL}" = "${CHECK_EMAIL}" ] && pass "session resolves to the check account" || fail "no session after sign-in"

# The stream stays open; curl stops after STREAM_SECONDS. The first event must already have arrived,
# which a buffering proxy would withhold.
started="$(date +%s%N)"
edge "${SERVED}" -N -b "${JAR}" -D "${WORK}/events.h" --max-time "${STREAM_SECONDS}" \
  "${ORIGIN}/api/boards/${CHECK_BOARD}/events" >"${WORK}/events" 2>/dev/null || true
elapsed_ms=$(( ($(date +%s%N) - started) / 1000000 ))
if grep -qi '^content-type: text/event-stream' "${WORK}/events.h" && grep -qx 'event: hello' "${WORK}/events"; then
  pass "live stream through the edge: text/event-stream, hello received (window ${elapsed_ms} ms)"
else
  fail "live stream: no text/event-stream hello within ${STREAM_SECONDS}s ($(head -1 "${WORK}/events.h" | tr -d '\r'))"
fi
code="$(edge "${SERVED}" -o /dev/null -w '%{http_code}' --max-time 5 "${ORIGIN}/api/boards/${CHECK_BOARD}/events" || true)"
[ "$code" = 401 ] && pass "anonymous stream refused (401)" || fail "anonymous stream answered HTTP ${code}"
edge "${SERVED}" -b "${JAR}" -o /dev/null -H "Origin: ${ORIGIN}" -X POST "${ORIGIN}/api/auth/sign-out" || true

# --- backups ------------------------------------------------------------------------------------------------
latest="$(find "${DUMP_DIR}" -maxdepth 1 -name "${DB_NAME}-*.dump" -mmin -1560 -print -quit 2>/dev/null || true)"
[ -n "$latest" ] && pass "logical dump younger than 26 h: $(basename "$latest")" \
  || echo "WARN  no logical dump younger than 26 h in ${DUMP_DIR} (first night, or run: systemctl start godseye-boards-dump.service)"

[ "${FAILED}" = 0 ] && echo "Boards hosting checks passed." || echo "Boards hosting checks FAILED."
exit "${FAILED}"
