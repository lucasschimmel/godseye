#!/usr/bin/env bash
# h11-ipv6-edge-ingress.sh - forward public IPv6 TCP 80/443 to the professional edge (N02, N04, N05, N08).
#
#   bash h11-ipv6-edge-ingress.sh apply     add the forward rule live + arm a 5-minute auto-rollback
#   bash h11-ipv6-edge-ingress.sh commit    after an external IPv6 check: disarm rollback, persist in /etc/nftables.conf
#   bash h11-ipv6-edge-ingress.sh rollback  remove the live rule and the persisted line
#   bash h11-ipv6-edge-ingress.sh status    show the rule (live and persisted)
#
# The IPv4 path is DNAT 65.108.38.218:{80,443} -> 10.20.1.10. IPv6 needs no translation: the routed
# /128 of the professional VM is forwarded as is, so the edge sees the real client address. Only
# TCP 80/443 to that single /128 is opened; the host itself, the games and work guests and every
# other port stay closed over IPv6 (h05-external-scan.ps1 checks this from outside).
# Run as root on the Proxmox host. Install a copy under /usr/local/lib/godseye so the rollback timer
# can call it after the SSH session is gone.
set -euo pipefail
umask 022

MODE="${1:-}"
CONF="${GODSEYE_NFT_CONF:-/etc/nftables.conf}"
PRO_V6="${GODSEYE_PRO_PUBLIC_V6:-2a01:4f9:3080:344e::100}"
UPLINK="${GODSEYE_UPLINK:-enp5s0}"
PRO_BRIDGE="${GODSEYE_PRO_BRIDGE:-vmbr1}"
TAG="godseye-edge-ipv6"
RULE="iifname \"${UPLINK}\" oifname \"${PRO_BRIDGE}\" ip6 daddr ${PRO_V6} tcp dport { 80, 443 } accept comment \"${TAG}\""
# Anchor in /etc/nftables.conf: the IPv4 edge forward written by p07-nftables-https.sh.
ANCHOR="iifname \"${UPLINK}\" oifname \"${PRO_BRIDGE}\" ip daddr 10.20.1.10 tcp dport { 80, 443 } accept"
LIB=/usr/local/lib/godseye
ROLLBACK_UNIT=h11-ipv6-rollback
WAIT="${GODSEYE_ROLLBACK_SECONDS:-300}"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
RB="/var/lib/godseye/rollback/h11-$TS"

[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }

live_handles() {
  nft -a list chain inet godseye_filter forward | awk -v tag="\"${TAG}\"" '$0 ~ tag { print $NF }'
}

remove_live() {
  local h
  for h in $(live_handles); do nft delete rule inet godseye_filter forward handle "$h"; done
}

remove_persisted() {
  if grep -qF "$TAG" "$CONF"; then
    mkdir -p "$RB"
    cp -a "$CONF" "$RB/nftables.conf"
    sed -i "/${TAG}/d" "$CONF"
    nft -c -f "$CONF"
  fi
}

case "$MODE" in
  apply)
    mkdir -p "$RB" "$LIB"
    nft list ruleset >"$RB/ruleset-before.nft"
    install -m 0750 "$0" "$LIB/h11-ipv6-edge-ingress.sh"
    # Armed BEFORE the change: if nothing disarms it, the rule disappears again.
    systemctl stop "$ROLLBACK_UNIT.timer" "$ROLLBACK_UNIT.service" 2>/dev/null || true
    systemd-run --quiet --unit="$ROLLBACK_UNIT" --on-active="$WAIT" \
      /usr/bin/bash "$LIB/h11-ipv6-edge-ingress.sh" rollback
    if [ -z "$(live_handles)" ]; then
      nft add rule inet godseye_filter forward "$RULE"
    fi
    echo "IPV6_EDGE_APPLIED rollback armed in ${WAIT}s (unit $ROLLBACK_UNIT.timer); test from outside, then: $0 commit"
    nft -a list chain inet godseye_filter forward | grep -F "$TAG"
    ;;
  commit)
    [ -n "$(live_handles)" ] || { echo "Rule is not live; run apply first." >&2; exit 1; }
    systemctl stop "$ROLLBACK_UNIT.timer" "$ROLLBACK_UNIT.service" 2>/dev/null || true
    if ! grep -qF "$TAG" "$CONF"; then
      mkdir -p "$RB"
      cp -a "$CONF" "$RB/nftables.conf"
      grep -qF "$ANCHOR" "$CONF" || { echo "Anchor rule not found in $CONF; add the IPv6 rule by hand." >&2; exit 1; }
      TMP="$(mktemp "${CONF}.XXXXXX")"
      awk -v anchor="$ANCHOR" -v rule="$RULE" '
        { print }
        index($0, anchor) && !done { match($0, /^[ \t]*/); print substr($0, 1, RLENGTH) rule; done = 1 }
      ' "$CONF" >"$TMP"
      nft -c -f "$TMP"
      chmod --reference="$CONF" "$TMP"
      mv -f "$TMP" "$CONF"
    fi
    # The persisted file must reproduce the live rule after a reboot or `systemctl reload nftables`.
    nft -c -f "$CONF"
    grep -nF "$TAG" "$CONF"
    echo "IPV6_EDGE_COMMITTED (persisted in $CONF; backup in $RB when changed)"
    ;;
  rollback)
    remove_live
    remove_persisted
    systemctl stop "$ROLLBACK_UNIT.timer" 2>/dev/null || true
    echo "IPV6_EDGE_ROLLED_BACK"
    ;;
  status)
    echo "live:";      nft -a list chain inet godseye_filter forward | grep -F "$TAG" || echo "  (none)"
    echo "persisted:"; grep -nF "$TAG" "$CONF" || echo "  (none)"
    systemctl list-timers "$ROLLBACK_UNIT.timer" --no-pager 2>/dev/null | sed -n '1,2p' || true
    ;;
  *)
    echo "usage: $0 apply|commit|rollback|status" >&2
    exit 2
    ;;
esac
