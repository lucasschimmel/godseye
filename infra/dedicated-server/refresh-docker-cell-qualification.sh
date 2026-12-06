#!/bin/bash
set -euo pipefail
umask 077
state=/var/lib/godseye/docker-cells
boot=$(cat /proc/sys/kernel/random/boot_id)
generation=$(systemctl show --value -p ActiveEnterTimestampMonotonic docker.service)
[[ "$generation" =~ ^[1-9][0-9]*$ ]]
nft list chain inet godseye_guest input | grep -F 'policy drop;' >/dev/null
/usr/local/lib/godseye/qualify-cell-isolation.sh
test "$generation" = "$(systemctl show --value -p ActiveEnterTimestampMonotonic docker.service)"
receipt=$(mktemp "$state/.qualification.XXXXXXXX")
trap 'rm -f -- "$receipt"' EXIT
jq -n --arg boot "$boot" --arg generation "$generation" --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --slurpfile capacity /etc/godseye/docker-cells-host-capacity.json '{bootId:$boot,dockerGeneration:$generation,checkedAt:$date,hostCapacity:$capacity[0]}' > "$receipt"
mv -f -- "$receipt" "$state/qualification.json"
