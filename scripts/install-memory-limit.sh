#!/usr/bin/env bash
# Caps the memory of Paseo and everything its agents start, with a systemd user drop-in (no root needed).
# Past the cap the kernel kills the biggest process inside Paseo (a test worker, a JVM) instead of freezing the machine,
# and OOMPolicy=continue keeps that kill from stopping Paseo itself.
#
#   scripts/install-memory-limit.sh [MAX] [SWAP]   default: auto and 2G of swap
#   scripts/install-memory-limit.sh --remove
#
# "auto" leaves room for what runs outside Paseo now (containers, browser, desktop) plus 3 GB, within 40-65% of the RAM.
# Run it again after that has changed much.
set -euo pipefail

dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/app-Paseo-.scope.d"
file="$dir/50-ade-memory.conf"

if [[ "${1:-}" == "--remove" ]]; then
  rm -f "$file"
  rmdir --ignore-fail-on-non-empty "$dir" 2>/dev/null || true
  systemctl --user daemon-reload
  echo "Removed $file"
  exit 0
fi

# Memory in use that is not file cache, in kB: of the machine, minus that of Paseo itself.
auto_max() {
  local total available paseo=0 group used
  total=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  available=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
  while read -r group; do
    used=$(awk '/^(anon|shmem) / {sum += $2} END {print int(sum / 1024)}' "$group/memory.stat" 2>/dev/null || echo 0)
    paseo=$((paseo + used))
  done < <(find "/sys/fs/cgroup/user.slice/user-$UID.slice" -type d -name 'app-Paseo-*.scope' 2>/dev/null)
  local max=$((total - (total - available - paseo) - 3 * 1024 * 1024))
  local low=$((total * 40 / 100)) high=$((total * 65 / 100))
  ((max < low)) && max=$low
  ((max > high)) && max=$high
  echo "$((max / 1024))M"
}

max="${1:-auto}"
[[ "$max" == auto ]] && max=$(auto_max)
swap="${2:-2G}"
for value in "$max" "$swap"; do
  [[ "$value" =~ ^[0-9]+[KMGT%]?$ ]] || { echo "Not a size: $value (examples: 16G, 55%)" >&2; exit 2; }
done

mkdir -p "$dir"
cat >"$file" <<CONF
# Written by ADE's scripts/install-memory-limit.sh
[Scope]
MemoryMax=$max
MemorySwapMax=$swap
OOMPolicy=continue
CONF
systemctl --user daemon-reload
echo "Wrote $file (MemoryMax=$max, MemorySwapMax=$swap). "
echo "Paseo that is running now:"
systemctl --user show 'app-Paseo-*.scope' -p Id,MemoryMax,OOMPolicy
