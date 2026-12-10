#!/usr/bin/env bash
# p20-publish-aaaa.sh - publish the edge AAAA records at OVH once IPv6 HTTPS works (N05).
#
#   bash p20-publish-aaaa.sh plan      list the A and AAAA records of the managed names
#   bash p20-publish-aaaa.sh apply     create the missing AAAA records (TTL copied from the A record)
#   bash p20-publish-aaaa.sh rollback  delete the AAAA records created by the last apply
#
# Run as root on godseye-pro. It reuses the OVH API credentials the edge already holds for DNS-01
# (rendered from OpenBao into /run/godseye/edge.env by render-edge-env.sh); they never reach argv,
# stdout or the repository. The A records stay: IPv4-only clients keep the shared IPv4 (N05).
#
# Gate: apply refuses unless the edge answers /healthz on the public IPv6 from this guest. The
# operator must ALSO pass the external check first (h05-external-scan.ps1 -Ipv6Edge, from a client
# with native IPv6): a local probe does not prove the host forward or the upstream route.
# An existing AAAA with another target is reported and left alone, never overwritten.
set -euo pipefail
set -f # "*.godseye" is a DNS wildcard, never a file glob
umask 077

MODE="${1:-}"
ZONE="${GODSEYE_DNS_ZONE:-lucasschimmel.fr}"
# Sub-domains relative to the zone. The wildcard covers app hosts (<app>.godseye...). Names with their
# own record (console.godseye -> private address) are NOT matched by the wildcard, by DNS rules.
NAMES="${GODSEYE_AAAA_NAMES:-godseye *.godseye}"
TARGET="${GODSEYE_PUBLIC_BIND6:-2a01:4f9:3080:344e::100}"
SITE_HOST="${GODSEYE_SITE_HOST:-godseye.lucasschimmel.fr}"
API="${GODSEYE_OVH_API:-https://eu.api.ovh.com/1.0}"
ENV_FILE="${GODSEYE_EDGE_ENV_FILE:-/run/godseye/edge.env}"
STATE="/var/lib/godseye/rollback/p20-publish-aaaa.last"

[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }
command -v jq >/dev/null || { echo "jq is required." >&2; exit 1; }
[ -r "$ENV_FILE" ] || { echo "Missing ${ENV_FILE}: start godseye-edge.service (OpenBao unsealed) first." >&2; exit 1; }

AK="" AS="" CK=""
while IFS='=' read -r key value; do
  case "$key" in
    OVH_APPLICATION_KEY) AK="$value" ;;
    OVH_APPLICATION_SECRET) AS="$value" ;;
    OVH_CONSUMER_KEY) CK="$value" ;;
  esac
done <"$ENV_FILE"
[ -n "$AK" ] && [ -n "$AS" ] && [ -n "$CK" ] || { echo "Incomplete OVH credentials in ${ENV_FILE}." >&2; exit 1; }

# OVH signature: "$1$" + sha1(AS+CK+METHOD+URL+BODY+TIMESTAMP joined by "+"). Headers go through a
# process-substitution curl config so no credential appears in the process list.
ovh() { # method path [json-body]
  local method="$1" url="${API}$2" body="${3:-}" ts sig
  local data=()
  [ -z "$body" ] || data=(--data "$body")
  ts="$(curl -fsS -m 10 "${API}/auth/time")"
  sig="$(printf '%s+%s+%s+%s+%s+%s' "$AS" "$CK" "$method" "$url" "$body" "$ts" | sha1sum | cut -d' ' -f1)"
  curl -fsS -m 20 -X "$method" -K <(
    printf 'header = "X-Ovh-Application: %s"\n' "$AK"
    printf 'header = "X-Ovh-Consumer: %s"\n' "$CK"
    printf 'header = "X-Ovh-Timestamp: %s"\n' "$ts"
    printf 'header = "X-Ovh-Signature: $1$%s"\n' "$sig"
    printf 'header = "Content-Type: application/json"\n'
  ) "${data[@]}" "$url"
}

records() { # fieldType -> JSON lines {id, subDomain, target, ttl}
  local id
  for id in $(ovh GET "/domain/zone/${ZONE}/record?fieldType=$1" | jq -r '.[]'); do
    ovh GET "/domain/zone/${ZONE}/record/${id}" | jq -c '{id, subDomain, target, ttl}'
  done
}

case "$MODE" in
  plan)
    A_RECORDS="$(records A)"
    AAAA_RECORDS="$(records AAAA)"
    for name in $NAMES; do
      echo "${name}.${ZONE}:"
      printf '%s\n' "$A_RECORDS" "$AAAA_RECORDS" | jq -r --arg n "$name" 'select(.subDomain == $n) | "  \(.id) target=\(.target) ttl=\(.ttl)"' 2>/dev/null || true
    done
    ;;
  apply)
    curl -fsS -m 10 --resolve "${SITE_HOST}:443:[${TARGET}]" "https://${SITE_HOST}/healthz" | grep -q godseye-edge-ok \
      || { echo "The edge does not answer on [${TARGET}]:443; run p20-edge-ipv6.sh apply first." >&2; exit 1; }
    A_RECORDS="$(records A)"
    AAAA_RECORDS="$(records AAAA)"
    created=()
    for name in $NAMES; do
      existing="$(printf '%s\n' "$AAAA_RECORDS" | jq -r --arg n "$name" 'select(.subDomain == $n) | .target' 2>/dev/null || true)"
      if [ -n "$existing" ]; then
        if [ "$existing" = "$TARGET" ]; then echo "${name}: AAAA already ${TARGET}"; else echo "${name}: AAAA exists with ${existing}; left unchanged" >&2; fi
        continue
      fi
      ttl="$(printf '%s\n' "$A_RECORDS" | jq -r --arg n "$name" 'select(.subDomain == $n) | .ttl' 2>/dev/null | head -n1)"
      [ -n "$ttl" ] || { echo "${name}: no A record to mirror; skipped" >&2; continue; }
      body="$(jq -cn --arg s "$name" --arg t "$TARGET" --argjson ttl "$ttl" '{fieldType: "AAAA", subDomain: $s, target: $t, ttl: $ttl}')"
      id="$(ovh POST "/domain/zone/${ZONE}/record" "$body" | jq -r '.id')"
      created+=("$id")
      echo "${name}: AAAA ${TARGET} created (id ${id}, ttl ${ttl})"
    done
    if [ "${#created[@]}" -gt 0 ]; then
      install -d -m 0700 "$(dirname "$STATE")"
      printf '%s\n' "${created[@]}" >"$STATE"
      ovh POST "/domain/zone/${ZONE}/refresh" >/dev/null
      echo "P20_AAAA_PUBLISHED zone refreshed; record ids saved in ${STATE}"
    fi
    ;;
  rollback)
    [ -s "$STATE" ] || { echo "No record created by a previous apply." >&2; exit 1; }
    while read -r id; do
      ovh DELETE "/domain/zone/${ZONE}/record/${id}" >/dev/null && echo "deleted ${id}"
    done <"$STATE"
    ovh POST "/domain/zone/${ZONE}/refresh" >/dev/null
    rm -f "$STATE"
    echo "P20_AAAA_ROLLED_BACK"
    ;;
  *)
    echo "usage: $0 plan|apply|rollback" >&2
    exit 2
    ;;
esac
