#!/usr/bin/env bash
# Apply only the exact build VM to pro VM TLS flow. The existing SSH, routing and NAT remain intact.
set -euo pipefail

case "${1:-}" in
  host)
    config=/etc/nftables.conf table=godseye_filter chain=forward
    rule='iifname "vmbr3" ip saddr 10.20.3.10 oifname "vmbr1" ip daddr 10.20.1.10 tcp dport 5443 accept'
    ;;
  pro)
    config=/etc/godseye/guest-fw.nft table=godseye_guest chain=input
    rule='ip saddr 10.20.3.10 ip daddr 10.20.1.10 tcp dport 5443 accept'
    ;;
  work)
    config=/etc/godseye/work-egress.nft table=godseye_egress chain=output
    rule='ip daddr 10.20.1.10 tcp dport 5443 accept'
    ;;
  *) printf '%s\n' 'Usage: p16-allow-registry-tls.sh host|pro|work' >&2; exit 64 ;;
esac

marker='godseye-registry-tls-link'
rule="$rule comment \"$marker\""
candidate=$(mktemp)
trap 'rm -f -- "$candidate"' EXIT
if ! grep -Fq "$marker" "$config"; then
  awk -v chain="$chain" -v rule="$rule" '
    { print }
    $1 == "chain" && $2 == chain { pending = 1 }
    pending && /type filter hook/ { print "        " rule; pending = 0; inserted++ }
    END { if (inserted != 1) exit 1 }
  ' "$config" >"$candidate"
  nft -c -f "$candidate"
  [[ -e "$config.before-registry-tls" ]] || cp -p -- "$config" "$config.before-registry-tls"
  install -o root -g root -m "$(stat -c '%a' "$config")" "$candidate" "$config"
fi

if ! nft list chain inet "$table" "$chain" | grep -Fq "$marker"; then
  printf 'insert rule inet %s %s %s\n' "$table" "$chain" "$rule" | nft -f -
fi
nft list chain inet "$table" "$chain" | grep -F "$marker"
