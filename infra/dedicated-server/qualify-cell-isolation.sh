#!/usr/bin/env bash
set -euo pipefail

# Exercise disposable runsc cells on the professional VM. Existing containers, rules and quota
# registrations are not modified. Requires the previously pinned Alpine image in the local cache.
mount=/srv/godseye/pg
image='alpine@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc'   # alpine:3.25, pulled by p08-deploy-cells.sh
[[ $EUID == 0 && $(findmnt -n -o TARGET,FSTYPE --target "$mount") == "$mount xfs" ]]
xfs_quota -x -c 'state -p' "$mount" | grep -q 'Enforcement: ON'
docker image inspect "$image" >/dev/null

directory=$(mktemp -d "$mount/.gse-isolation-proof.XXXXXXXX")
suffix=${directory##*.}
name="gse-proof-$suffix"
ids=()
containers=()
networks=()
volumes=()
cleanup() {
  local result=$?
  trap - EXIT
  set +e
  if ((result != 0)); then
    for container in "${containers[@]}"; do docker logs --tail 10 "$container" >&2; done
  fi
  for container in "${containers[@]}"; do docker container rm -f "$container" >/dev/null || result=1; done
  for network in "${networks[@]}"; do docker network rm "$network" >/dev/null || result=1; done
  for volume in "${volumes[@]}"; do docker volume rm "$volume" >/dev/null || result=1; done
  for slot in a b; do
    if [[ -d "$directory/$slot" ]]; then
      rm -f -- "$directory/$slot/own" "$directory/$slot/small" "$directory/$slot/over" || result=1
      rmdir -- "$directory/$slot" || result=1
    fi
  done
  for id in "${ids[@]}"; do xfs_quota -x -c "limit -p bsoft=0 bhard=0 $id" "$mount" >/dev/null || result=1; done
  rmdir -- "$directory" || result=1
  if ((result == 0)); then echo 'PASS disposable runtime, network and storage release'; fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
trap 'echo "Qualification failed at line $LINENO" >&2' ERR

# Select high, otherwise unused ids. The database helper allocates its registered ids separately.
read -r block </proc/sys/kernel/random/uuid
hextet=${block:0:4}
for slot in a b; do
  id=$((1500000000 + 16#${block:0:7} * 2))
  [[ $slot == a ]] || id=$((id + 1))
  if grep -Eq ":$id$" /etc/projid; then exit 1; fi
  if xfs_quota -x -c 'report -p -b -N' "$mount" | grep -Eq "^#$id[[:space:]]"; then exit 1; fi
  mkdir -m 700 "$directory/$slot"
  chown 65532:65532 "$directory/$slot"
  xfs_quota -x -c "project -s -p $directory/$slot $id" "$mount"
  ids+=("$id")
  xfs_quota -x -c "limit -p bsoft=2m bhard=2m $id" "$mount"
  printf '%s\n' "$slot" >"$directory/$slot/own"
  chmod 644 "$directory/$slot/own"
  docker volume create --name "$name-$slot-data" --opt type=none --opt o=bind \
    --opt "device=$directory/$slot" >/dev/null
  volumes+=("$name-$slot-data")
  docker network create --internal --ipv6 --subnet "fd42:$hextet:$([[ $slot == a ]] && echo 1 || echo 2)::/64" \
    --opt com.docker.network.bridge.gateway_mode_ipv4=isolated \
    --opt com.docker.network.bridge.gateway_mode_ipv6=isolated "$name-$slot" >/dev/null
  networks+=("$name-$slot")
  network_id=$(docker network inspect --format '{{.Id}}' "$name-$slot")
  [[ -z $(ip -o -4 address show dev "br-${network_id:0:12}") ]]
  [[ -z $(ip -o -6 address show dev "br-${network_id:0:12}" scope global) ]]
  docker create --pull never --name "$name-$slot-app" --runtime runsc --user 65532:65532 \
    --read-only --cap-drop ALL --security-opt no-new-privileges --memory 512m --memory-swap 512m \
    --cpus 0.25 --pids-limit 128 --tmpfs /tmp:rw,noexec,nosuid,nodev,size=8m,mode=1777 \
    --network "$name-$slot" --mount "type=volume,source=$name-$slot-data,target=/data,volume-nocopy" \
    "$image" sh -ec 'nc -lk -s 0.0.0.0 -p 18080 -e /bin/cat &
      exec nc -lk -s :: -p 18081 -e /bin/cat' >/dev/null
  containers+=("$name-$slot-app")
  docker start "$name-$slot-app" >/dev/null
  pid=$(docker inspect --format '{{.State.Pid}}' "$name-$slot-app")
  cgroup=$(awk -F: '$1 == "0" && $2 == "" {print $3}' "/proc/$pid/cgroup")
  [[ $cgroup == /system.slice/docker-*.scope ]]
  cgroup="/sys/fs/cgroup$cgroup"
  read -r quota period <"$cgroup/cpu.max"
  [[ $quota =~ ^[0-9]+$ && $period =~ ^[0-9]+$ && $((quota * 4)) == "$period" ]]
  [[ $(<"$cgroup/memory.max") == 536870912 && $(<"$cgroup/memory.swap.max") == 0 ]]
  [[ $(<"$cgroup/pids.max") == 128 ]]
done
printf '%s\n' 'PASS isolated bridges and effective CPU, RAM, swap and PID limits'

a="$name-a-app"
b="$name-b-app"
[[ $(docker exec "$a" id -u) == 65532 && $(docker exec "$b" id -u) == 65532 ]]
[[ $(docker exec "$a" cat /data/own) == a && $(docker exec "$b" cat /data/own) == b ]]
docker exec "$a" test ! -S /var/run/docker.sock
docker exec "$b" test ! -S /var/run/docker.sock
printf '%s\n' 'PASS runtime fixtures have separate data and no Docker socket'

docker exec "$a" dd if=/dev/zero of=/data/small bs=1M count=1 conv=fsync 2>/dev/null
if result=$(docker exec "$a" dd if=/dev/zero of=/data/over bs=1M count=4 conv=fsync 2>&1); then
  echo 'FAIL write exceeded the cell quota'
  exit 1
fi
[[ $result == *'Disk quota exceeded'* || $result == *'No space left on device'* ]]
docker exec "$b" dd if=/dev/zero of=/data/small bs=1M count=1 conv=fsync 2>/dev/null
printf '%s\n' 'PASS 2 MiB XFS hard quota denies excess data, adjacent quota remains writable'

docker stop -t 3 "$a" >/dev/null
[[ $(docker inspect --format '{{.State.Running}}' "$a") == false ]]
docker start "$a" >/dev/null
[[ $(docker exec "$a" cat /data/own) == a ]]
[[ $(docker exec "$a" stat -c %s /data/small) == 1048576 ]]
printf '%s\n' 'PASS exact runtime restart retains its quota-managed volume and data'

for direction in "$a $b" "$b $a"; do
  read -r source destination <<<"$direction"
  ipv4=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$destination")
  ipv6=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.GlobalIPv6Address}}{{end}}' "$destination")
  [[ -n $ipv4 && -n $ipv6 ]]
  for pair in "$ipv4 18080" "$ipv6 18081"; do
    read -r address port <<<"$pair"
    docker exec "$destination" nc -z -w 3 "$address" "$port"
    if docker exec "$source" nc -z -w 3 "$address" "$port" >/dev/null 2>&1; then
      echo 'FAIL adjacent runtime listener was reachable'
      exit 1
    fi
    docker exec "$destination" nc -z -w 3 "$address" "$port"
  done
done
printf '%s\n' 'PASS cross-cell IPv4 and IPv6 connections refused with positive listener controls'
