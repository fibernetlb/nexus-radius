#!/usr/bin/env bash
# Installs only local, already reviewed update tools. Never contacts a network.
set -euo pipefail
[[ $(id -u) == 0 ]] || { echo 'Run with sudo.' >&2; exit 1; }
[[ $# == 0 || $# == 1 && $1 == --offline ]] || { echo 'Usage: install-update.sh [--offline]' >&2; exit 1; }
source_dir=$(cd -- "$(dirname -- "$0")" && pwd)
[[ -f "$source_dir/accel-radius-update.mjs" && -f "$source_dir/core.mjs" ]] || exit 1
install -d -m 0755 -o root -g root /usr/local/lib/accel-radius-updater
install -d -m 0755 -o root -g root /etc/accel-radius
install -d -m 0700 -o root -g root /var/lib/accel-radius-updates /var/backups/accel-radius
for file in accel-radius-update.mjs core.mjs probe-release.mjs; do
  install -m 0644 -o root -g root "$source_dir/$file" "/usr/local/lib/accel-radius-updater/$file"
done
install -m 0755 -o root -g root "$source_dir/accel-radius-update" /usr/local/sbin/accel-radius-update
for file in nexus-radius-update.service nexus-radius-update.timer; do
  install -m 0644 -o root -g root "$source_dir/$file" "/etc/systemd/system/$file"
done
if [[ ! -e /etc/accel-radius/update.json ]]; then
  install -m 0600 -o root -g root /dev/null /etc/accel-radius/update.json
  printf '%s\n' '{"schema":1,"repository":"","mode":"manual"}' > /etc/accel-radius/update.json
fi
if [[ -d /run/systemd/system && $# == 0 ]]; then systemctl daemon-reload; fi
echo 'GitHub update tools installed locally. No repository was changed and no release was downloaded.'
echo 'An unconfigured installation keeps its update timer disabled.'
