#!/usr/bin/env bash
# Run inside a fresh Ubuntu target, after /cdrom/nexus has been copied into it.
set -euo pipefail
umask 077
die() { printf '%s\n' "Offline install: $*" >&2; exit 1; }
[[ $(id -u) == 0 ]] || die 'Run as root inside the installed target.'
source /etc/os-release
[[ ${ID:-} == ubuntu && ${VERSION_ID:-} == 24.04 ]] || die 'Ubuntu 24.04 is required.'
[[ $(dpkg --print-architecture) == amd64 ]] || die 'This appliance requires amd64.'
BUNDLE=$(realpath -e -- "${1:-/opt/nexus-install}")
[[ $BUNDLE != / && -d $BUNDLE/debs && -f $BUNDLE/SHA256SUMS ]] || die 'Incomplete /opt/nexus-install bundle.'
[[ $BUNDLE =~ ^/[A-Za-z0-9_./+-]+$ ]] || die 'The bundle path must be a safe local filesystem path.'
TARGET=/opt/accel-radius
CONFIG=/etc/accel-radius
STATE=/var/lib/accel-radius
NODE=/usr/local/bin/accel-radius-node
[[ ! -e $TARGET/src/server.mjs && ! -e $CONFIG/environment && ! -e $STATE/nexus.sqlite ]] || die 'Existing application/data detected. This installer only bootstraps a fresh appliance.'

declare -A VERIFIED=()
while read -r digest name extra; do
  [[ -n ${digest:-} ]] || continue
  name=${name#\*}; name=${name#./}
  [[ $digest =~ ^[[:xdigit:]]{64}$ && -z ${extra:-} && $name =~ ^[A-Za-z0-9_./+:%~-]+$ ]] || die 'Malformed SHA256SUMS line.'
  [[ $name != /* && ! $name =~ (^|/)\.\.(/|$) ]] || die 'Unsafe manifest path.'
  resolved=$(realpath -e -- "$BUNDLE/$name")
  [[ $resolved == "$BUNDLE/"* && -f $resolved && ! -L $BUNDLE/$name ]] || die 'Manifest path escapes the bundle or is not a regular file.'
  VERIFIED["$name"]=1
done < "$BUNDLE/SHA256SUMS"
for required in app.tar.gz node.tar.xz install-offline.sh appliance-setup.mjs nexus-appliance-setup.service debs/Packages debs/manifest.json; do
  [[ ${VERIFIED[$required]:-} == 1 ]] || die "Missing manifest entry: $required"
done
(cd -- "$BUNDLE" && sha256sum --check --strict SHA256SUMS)
mapfile -d '' -t DEBS < <(find "$BUNDLE/debs" -maxdepth 1 -type f -name '*.deb' -print0 | sort -z)
[[ ${#DEBS[@]} -gt 0 ]] || die 'No offline Debian packages were bundled.'
for package in "${DEBS[@]}"; do
  [[ ${VERIFIED[debs/$(basename -- "$package")]:-} == 1 ]] || die 'Unverified package in debs directory.'
done
INDEXED=0
while IFS= read -r line; do
  if [[ $line == 'Filename: '* ]]; then
    filename=${line#Filename: }
    [[ $filename =~ ^\./[A-Za-z0-9_.+:%~=-]+\.deb$ ]] || die 'The package index contains a nonlocal package path.'
    [[ ${VERIFIED[debs/${filename#./}]:-} == 1 ]] || die 'The package index references an unverified DEB.'
    INDEXED=$((INDEXED+1))
  fi
done < "$BUNDLE/debs/Packages"
[[ $INDEXED -gt 0 ]] || die 'The verified local package index is empty.'

WORK=$(mktemp -d /tmp/nexus-offline-install-XXXXXX)
POLICY=/usr/sbin/policy-rc.d
POLICY_SAVED=0
cleanup() {
  if [[ $POLICY_SAVED == 1 ]]; then
    rm -f -- "$POLICY"
    if [[ -e $WORK/policy-rc.d || -L $WORK/policy-rc.d ]]; then cp -a -- "$WORK/policy-rc.d" "$POLICY"; fi
  fi
  # WORK is a literal mktemp child of /tmp, never an input-derived directory.
  [[ $WORK == /tmp/nexus-offline-install-* ]] && rm -rf -- "$WORK"
}
trap cleanup EXIT
if [[ -e $POLICY || -L $POLICY ]]; then cp -a -- "$POLICY" "$WORK/policy-rc.d"; fi
POLICY_SAVED=1
printf '#!/bin/sh\nexit 101\n' > "$POLICY"
chmod 0755 "$POLICY"
export DEBIAN_FRONTEND=noninteractive
# APT resolves against the actual installed Ubuntu base. Do not explicitly
# request every bundled library: that would force unrelated core upgrades.
# Only the verified local file repository is visible; no remote fallback or
# host apt.conf.d hooks/preferences are loaded. File transport populates its
# private cache, so --no-download must not disable that local copy operation.
install -d -m 0700 "$WORK/apt/lists/partial" "$WORK/apt/archives/partial" "$WORK/apt/log"
printf 'deb [trusted=yes] file:%s/debs ./\n' "$BUNDLE" > "$WORK/apt/sources.list"
printf 'Dir::Etc::parts "-";\nDir::Etc::main "/dev/null";\n' > "$WORK/apt/apt.conf"
export APT_CONFIG="$WORK/apt/apt.conf"
APT=(apt-get -o Dir::Etc::sourcelist="$WORK/apt/sources.list" -o Dir::Etc::sourceparts=-
  -o Dir::Etc::main=/dev/null -o Dir::Etc::parts=-
  -o Dir::Etc::preferences=/dev/null -o Dir::Etc::preferencesparts=-
  -o Dir::State::status=/var/lib/dpkg/status -o Dir::State::lists="$WORK/apt/lists"
  -o Dir::Cache::archives="$WORK/apt/archives" -o Dir::Log="$WORK/apt/log"
  -o APT::Sandbox::User=root -o Acquire::Languages=none -o Acquire::Retries=0)
REQUIRED_PACKAGES=(freeradius freeradius-rest freeradius-utils ca-certificates openssl xz-utils iproute2 python3)
"${APT[@]}" update
"${APT[@]}" --no-remove --no-upgrade --no-install-recommends -y install "${REQUIRED_PACKAGES[@]}"
unset APT_CONFIG
for package in "${REQUIRED_PACKAGES[@]}"; do
  [[ $(dpkg-query -W -f='${Status}' "$package") == 'install ok installed' ]] || die "Required package not installed: $package"
done

node_root=$(tar -tJf "$BUNDLE/node.tar.xz" | awk -F/ 'NR==1 {root=$1} END {print root}')
[[ $node_root =~ ^node-v24\.[0-9]+\.[0-9]+-linux-x64$ ]] || die 'The bundled Node archive must be an official stable Node24 linux-x64 build.'
[[ $(tar -tJvf "$BUNDLE/node.tar.xz" "$node_root/bin/node" | cut -c1) == '-' ]] || die 'Node executable is not a regular archive member.'
install -d -m 0700 "$WORK/node" "$WORK/app"
tar -xJf "$BUNDLE/node.tar.xz" -C "$WORK/node" --strip-components=2 --no-same-owner --no-same-permissions "$node_root/bin/node"
install -o root -g root -m 0755 "$WORK/node/node" "$NODE"
"$NODE" -e 'if(process.platform!=="linux"||process.arch!=="x64"||Number(process.versions.node.split(".")[0])!==24)process.exit(1)'

while IFS= read -r name; do
  name=${name#./}
  [[ $name == accel-radius/ || $name == accel-radius/* ]] || die 'app.tar.gz must have one accel-radius/ root.'
  [[ $name =~ ^[A-Za-z0-9_./+-]+$ && ! $name =~ (^|/)\.\.(/|$) ]] || die 'Unsafe application archive path.'
  [[ ! $name =~ (^|/)(data|node_modules|\.git|initial-login|environment)(/|$) && ! $name =~ \.(sqlite|db)(-[A-Za-z]+)?$ && ! $name =~ \.(key|pem|p12|pfx)$ ]] || die 'Runtime data or secrets must not be bundled.'
  [[ ! $name =~ (^|/)\.env[^/]*(/|$) || $name == */.env.example ]] || die 'Only the source .env.example may be bundled.'
done < <(tar -tzf "$BUNDLE/app.tar.gz")
while IFS= read -r listing; do
  [[ ${listing:0:1} == '-' || ${listing:0:1} == d ]] || die 'Application archives may contain regular files and directories only.'
done < <(tar -tvzf "$BUNDLE/app.tar.gz")
tar -xzf "$BUNDLE/app.tar.gz" -C "$WORK/app" --no-same-owner --no-same-permissions
[[ -f $WORK/app/accel-radius/src/server.mjs && -f $WORK/app/accel-radius/scripts/render-radius.mjs ]] || die 'Application archive is incomplete.'
id accel-radius >/dev/null 2>&1 || useradd --system --home-dir "$STATE" --shell /usr/sbin/nologin accel-radius
install -d -m 0755 "$TARGET"
cp -a -- "$WORK/app/accel-radius/." "$TARGET/"
chown -R root:root "$TARGET"
find "$TARGET" -type d -exec chmod 0755 {} +
find "$TARGET" -type f -exec chmod 0644 {} +
install -d -m 0750 -o root -g accel-radius "$CONFIG"
install -d -m 0700 -o accel-radius -g accel-radius "$STATE"
install -d -m 0755 /usr/local/lib/accel-radius
install -o root -g root -m 0644 "$BUNDLE/appliance-setup.mjs" /usr/local/lib/accel-radius/appliance-setup.mjs
install -o root -g root -m 0644 "$BUNDLE/nexus-appliance-setup.service" /etc/systemd/system/nexus-appliance-setup.service
install -o root -g root -m 0644 "$TARGET/deploy/nexus-radius.service" /etc/systemd/system/nexus-radius.service
install -o root -g root -m 0644 "$TARGET/deploy/nexus-freeradius.service" /etc/systemd/system/nexus-freeradius.service
install -o root -g root -m 0755 "$TARGET/deploy/accel-radius-sync" /usr/local/sbin/accel-radius-sync
for unit in nexus-radius nexus-freeradius; do
  install -d -m 0755 "/etc/systemd/system/$unit.service.d"
  printf '[Unit]\nRequires=nexus-appliance-setup.service\nAfter=nexus-appliance-setup.service\n' > "/etc/systemd/system/$unit.service.d/appliance.conf"
  chmod 0644 "/etc/systemd/system/$unit.service.d/appliance.conf"
done
if [[ -f $BUNDLE/appliance.conf ]]; then
  [[ ${VERIFIED[appliance.conf]:-} == 1 ]] || die 'Unverified appliance.conf.'
  install -o root -g root -m 0600 "$BUNDLE/appliance.conf" "$CONFIG/appliance.conf"
else
  printf 'APPLIANCE_TIMEZONE=Asia/Beirut\n# Optional already-assigned IPv4 address:\n# SERVER_IP=192.0.2.10\n' > "$CONFIG/appliance.conf"
  chmod 0600 "$CONFIG/appliance.conf"
fi
if [[ -f $TARGET/deploy/update/install-update.sh ]]; then
  bash "$TARGET/deploy/update/install-update.sh" --offline
fi
systemctl --root=/ disable freeradius.service >/dev/null 2>&1 || true
systemctl --root=/ mask freeradius.service >/dev/null
systemctl --root=/ enable nexus-appliance-setup.service nexus-radius.service nexus-freeradius.service
printf '%s\n' 'Offline files installed. First boot will generate unique credentials, TLS and a clean database.'
printf '%s\n' 'No NAS, subscriber, payment or source-server credentials have been copied.'
