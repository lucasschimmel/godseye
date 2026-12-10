#!/usr/bin/env bash
# p20-edge-ipv6.sh - make the edge Caddy dual-stack on godseye-pro (N02, N05, N07).
#
#   bash p20-edge-ipv6.sh apply     recreate godseye-edge-net with a ULA subnet and publish 80/443 on the
#                                   routed public IPv6 of the guest; rolls back by itself if the edge fails
#   bash p20-edge-ipv6.sh rollback  return to the IPv4-only network and start script saved by the last apply
#   bash p20-edge-ipv6.sh status    show the network, the published ports and an IPv6 health probe
#
# Why the network itself becomes dual-stack: publishing an IPv6 host address on an IPv4-only Docker
# network makes docker-proxy relay the connection, and the edge then sees the bridge gateway instead
# of the client address. With a ULA subnet, Docker's ip6tables DNAT keeps the real source (the IPv4
# path already does). The subnet is outside the cell pool fd47:6f64:7365:1000::/52.
#
# Only the PUBLIC listener gets IPv6 (webhook, /healthz, app hosts). The private console listener stays
# on the WireGuard-routed address. p10-install-edge-caddy.sh renders the same flags for a reinstall.
# Requires OpenBao unsealed: godseye-edge.service renders the DNS-01 credentials before every start.
set -euo pipefail
umask 022

MODE="${1:-}"
PUBLIC_BIND="${GODSEYE_PUBLIC_BIND:-10.20.1.10}"
PUBLIC_BIND6="${GODSEYE_PUBLIC_BIND6:-2a01:4f9:3080:344e::100}"
SITE_HOST="${GODSEYE_SITE_HOST:-godseye.lucasschimmel.fr}"
EDGE_CONTAINER="${GODSEYE_EDGE_CONTAINER:-godseye-edge}"
EDGE_NETWORK="${GODSEYE_EDGE_NETWORK:-godseye-edge-net}"
EDGE_SUBNET="${GODSEYE_EDGE_SUBNET:-172.30.0.0/24}"
EDGE_GATEWAY="${GODSEYE_EDGE_GATEWAY:-172.30.0.1}"
EDGE_SUBNET6="${GODSEYE_EDGE_SUBNET6:-fd47:6f64:7365:100::/64}"
EDGE_GATEWAY6="${GODSEYE_EDGE_GATEWAY6:-fd47:6f64:7365:100::1}"
LIB_DIR="${GODSEYE_LIB_DIR:-/usr/local/lib/godseye}"
START="${LIB_DIR}/start-edge.sh"
BAO_ADDR="${GODSEYE_BAO_ADDR:-https://127.0.0.1:8200}"
BAO_CACERT="${GODSEYE_BAO_CACERT:-/etc/openbao/bao.crt}"
STATE_DIR=/var/lib/godseye/rollback
LAST="${STATE_DIR}/p20-edge-ipv6.last"

[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }

network_is_dual_stack() {
  [ "$(docker network inspect "$EDGE_NETWORK" --format '{{.EnableIPv6}}' 2>/dev/null)" = true ]
}

# Only the edge may sit on the edge network; anything else would lose connectivity on recreation.
other_members() {
  docker network inspect "$EDGE_NETWORK" --format '{{range .Containers}}{{.Name}} {{end}}' 2>/dev/null \
    | tr ' ' '\n' | grep -v -x -e '' -e "$EDGE_CONTAINER" || true
}

recreate_network() { # $1 = dual|v4
  docker rm -f "$EDGE_CONTAINER" >/dev/null 2>&1 || true
  docker network rm "$EDGE_NETWORK" >/dev/null 2>&1 || true
  if [ "$1" = dual ]; then
    docker network create --driver bridge --ipv6 \
      --subnet "$EDGE_SUBNET" --gateway "$EDGE_GATEWAY" \
      --subnet "$EDGE_SUBNET6" --gateway "$EDGE_GATEWAY6" "$EDGE_NETWORK" >/dev/null
  else
    docker network create --driver bridge --subnet "$EDGE_SUBNET" --gateway "$EDGE_GATEWAY" "$EDGE_NETWORK" >/dev/null
  fi
}

edge_healthy() { # $1 = address literal for curl --resolve
  local i
  for i in $(seq 1 20); do
    if curl -fsS -m 5 --resolve "${SITE_HOST}:443:$1" "https://${SITE_HOST}/healthz" 2>/dev/null | grep -q godseye-edge-ok; then
      return 0
    fi
    sleep 3
  done
  return 1
}

restore() { # $1 = rollback directory
  echo "Restoring the IPv4-only edge from $1" >&2
  install -m 0750 "$1/start-edge.sh" "$START"
  recreate_network v4
  systemctl restart godseye-edge.service
}

case "$MODE" in
  apply)
    code="$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$BAO_CACERT" "${BAO_ADDR}/v1/sys/health" 2>/dev/null || true)"
    case "$code" in 200 | 429) ;; *) echo "OpenBao is not unsealed (health ${code}); the edge could not restart. Nothing changed." >&2; exit 1 ;; esac
    ip -6 addr show | grep -qF "inet6 ${PUBLIC_BIND6}/" || { echo "${PUBLIC_BIND6} is not configured on this guest." >&2; exit 1; }
    others="$(other_members)"
    [ -z "$others" ] || { echo "Other containers on ${EDGE_NETWORK}: ${others}. Nothing changed." >&2; exit 1; }
    grep -q -- "-p \"${PUBLIC_BIND}:443:443\"" "$START" || { echo "Unexpected ${START}; reinstall with p10-install-edge-caddy.sh." >&2; exit 1; }

    RB="${STATE_DIR}/p20-edge-ipv6-$(date -u +%Y%m%dT%H%M%SZ)"
    install -d -m 0700 "$RB"
    cp -a "$START" "$RB/start-edge.sh"
    docker network inspect "$EDGE_NETWORK" >"$RB/network.json"
    echo "$RB" >"$LAST"
    echo "Rollback copy: $RB"

    TMP="$(mktemp "${START}.XXXXXX")"
    if grep -qF "[${PUBLIC_BIND6}]:443:443" "$START"; then
      cp -a "$START" "$TMP"
    else
      sed "s|-p \"${PUBLIC_BIND}:443:443\"|-p \"${PUBLIC_BIND}:443:443\" -p \"[${PUBLIC_BIND6}]:80:80\" -p \"[${PUBLIC_BIND6}]:443:443\"|" "$START" >"$TMP"
    fi
    bash -n "$TMP"
    grep -qF "[${PUBLIC_BIND6}]:443:443" "$TMP" || { rm -f "$TMP"; echo "Could not render the IPv6 publish flags." >&2; exit 1; }
    chmod 0750 "$TMP"
    mv -f "$TMP" "$START"

    network_is_dual_stack || recreate_network dual
    if ! systemctl restart godseye-edge.service \
      || ! docker exec "$EDGE_CONTAINER" caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 \
      || ! edge_healthy "$PUBLIC_BIND" || ! edge_healthy "[${PUBLIC_BIND6}]"; then
      restore "$RB"
      edge_healthy "$PUBLIC_BIND" && echo "IPv4 edge restored." >&2
      exit 1
    fi
    echo "P20_EDGE_DUAL_STACK ok: ${PUBLIC_BIND} and [${PUBLIC_BIND6}] serve ${SITE_HOST}/healthz"
    docker port "$EDGE_CONTAINER"
    ;;
  rollback)
    [ -f "$LAST" ] || { echo "No previous apply recorded." >&2; exit 1; }
    restore "$(cat "$LAST")"
    edge_healthy "$PUBLIC_BIND" && echo "P20_ROLLED_BACK IPv4 edge healthy"
    ;;
  status)
    docker network inspect "$EDGE_NETWORK" --format 'network {{.Name}} ipv6={{.EnableIPv6}} {{json .IPAM.Config}}'
    docker port "$EDGE_CONTAINER" || true
    for a in "$PUBLIC_BIND" "[${PUBLIC_BIND6}]"; do
      printf '%s healthz: ' "$a"
      curl -sS -m 5 -o /dev/null -w '%{http_code}\n' --resolve "${SITE_HOST}:443:${a}" "https://${SITE_HOST}/healthz" || true
    done
    ;;
  *)
    echo "usage: $0 apply|rollback|status" >&2
    exit 2
    ;;
esac
