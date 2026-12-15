#!/usr/bin/env bash
# Installs local update tools. Daily checks never install a release.
set -euo pipefail
[[ $(id -u) == 0 ]] || { echo 'Run with sudo.' >&2; exit 1; }
[[ $# == 0 || $# == 1 && $1 == --offline ]] || { echo 'Usage: install-update.sh [--offline]' >&2; exit 1; }
source_dir=$(cd -- "$(dirname -- "$0")" && pwd)
[[ -f "$source_dir/accel-radius-update.mjs" && -f "$source_dir/core.mjs" && -f "$source_dir/update-broker.py" && -f "$source_dir/nas-sync.py" && -f "$source_dir/system-control.py" && -f "$source_dir/radius-logs.py" ]] || exit 1
[[ -x /usr/bin/python3 ]] || { echo 'Python3 is required for local update control.' >&2; exit 1; }
install -d -m 0755 -o root -g root /usr/local/lib/accel-radius-updater
install -d -m 0755 -o root -g root /etc/accel-radius
install -d -m 0700 -o root -g root /var/lib/accel-radius-updates /var/backups/accel-radius
# The broker masks these private parents when it starts. Create them first;
# the independent worker needs /var/lib writes for transient probe aliases.
for directory in /var/lib/private /var/lib/nexus-radius-update-seeds; do
  [[ ! -L "$directory" ]] || { echo 'A private update-state parent is a symlink.' >&2; exit 1; }
  if [[ ! -e "$directory" ]]; then install -d -m 0700 -o root -g root "$directory"; fi
  [[ -d "$directory" && $(stat -c %u "$directory") == 0 && $(stat -c %a "$directory") == 700 ]] || { echo 'Private update-state parents must be root-owned directories with mode 0700.' >&2; exit 1; }
done
for file in accel-radius-update.mjs core.mjs probe-release.mjs update-broker.py nas-sync.py system-control.py radius-logs.py; do
  install -m 0644 -o root -g root "$source_dir/$file" "/usr/local/lib/accel-radius-updater/$file"
done
install -m 0755 -o root -g root "$source_dir/accel-radius-update" /usr/local/sbin/accel-radius-update
install -m 0755 -o root -g root "$source_dir/../accel-radius-sync" /usr/local/sbin/accel-radius-sync
for file in nexus-radius-update.service nexus-radius-update.timer nexus-radius-update-broker.service nexus-radius-update-worker.service; do
  install -m 0644 -o root -g root "$source_dir/$file" "/etc/systemd/system/$file"
done
mode=$(/usr/bin/python3 /usr/local/lib/accel-radius-updater/update-broker.py --bootstrap)
if [[ $# == 1 ]]; then
  systemctl --root=/ enable nexus-radius-update-broker.service
  if [[ $mode == check ]]; then systemctl --root=/ enable nexus-radius-update.timer; else systemctl --root=/ disable nexus-radius-update.timer; fi
elif [[ -d /run/systemd/system ]]; then
  systemctl daemon-reload
  systemctl enable --now nexus-radius-update-broker.service
  if [[ $mode == check ]]; then systemctl enable --now nexus-radius-update.timer; else systemctl disable --now nexus-radius-update.timer; fi
fi
echo 'Local dashboard update control installed. Releases install only after an explicit Update action.'
echo 'Existing configured repository/mode were preserved; fresh installations check fibernetlb/nexus-radius daily.'
