#!/usr/bin/env bash
# Native installer for a dedicated Ubuntu 24.04/Debian 12+ RADIUS host.
# This installer never contacts or changes an accel-ppp machine.
set -euo pipefail
[[ $(id -u) == 0 ]] || { echo 'Run this installer as root.' >&2; exit 1; }
source /etc/os-release
[[ "$ID" == ubuntu || "$ID" == debian ]] || { echo 'Supported: Ubuntu or Debian.' >&2; exit 1; }
SOURCE=$(cd -- "$(dirname -- "$0")/.." && pwd)
TARGET=/opt/accel-radius
CONFIG=/etc/accel-radius
STATE=/var/lib/accel-radius
NODE=/usr/local/bin/accel-radius-node
[[ "$SOURCE" != / && -f "$SOURCE/src/server.mjs" ]] || exit 1
if systemctl is-active --quiet freeradius || systemctl is-active --quiet radiusd; then
 echo 'An existing RADIUS service is active. Use manual integration; no files were replaced.' >&2; exit 1
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq freeradius freeradius-rest freeradius-utils ca-certificates curl openssl xz-utils python3
systemctl stop freeradius || true
systemctl disable freeradius || true
if [[ ! -x "$NODE" ]]; then
 architecture=$(uname -m)
 case "$architecture" in x86_64) architecture=x64;; aarch64) architecture=arm64;; *) echo 'Unsupported Node architecture.' >&2; exit 1;; esac
 task_tmp=$(mktemp -d)
 curl -fsS https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt -o "$task_tmp/SHASUMS256.txt"
 archive=$(awk -v arch="$architecture" '$2 ~ "-linux-"arch".tar.xz$" {print $2}' "$task_tmp/SHASUMS256.txt")
 [[ "$archive" =~ ^node-v24\.[0-9]+\.[0-9]+-linux-(x64|arm64)\.tar\.xz$ ]] || { echo 'Invalid Node release manifest.' >&2; exit 1; }
 curl -fsS "https://nodejs.org/dist/latest-v24.x/$archive" -o "$task_tmp/$archive"
 (cd "$task_tmp" && grep " $archive$" SHASUMS256.txt | sha256sum -c -)
 tar -xJf "$task_tmp/$archive" -C /opt
 ln -sfn "/opt/${archive%.tar.xz}/bin/node" "$NODE"
fi
"$NODE" -e 'if(Number(process.versions.node.split(".")[0])<24)process.exit(1)'
id accel-radius >/dev/null 2>&1 || useradd --system --home-dir "$STATE" --shell /usr/sbin/nologin accel-radius
install -d -m 0755 "$TARGET"
install -d -m 0750 -o root -g accel-radius "$CONFIG"
install -d -m 0700 -o accel-radius -g accel-radius "$STATE"
if [[ "$SOURCE" != "$TARGET" ]]; then
 cp -a "$SOURCE/src" "$SOURCE/public" "$SOURCE/scripts" "$SOURCE/deploy" "$SOURCE/tests" "$SOURCE/package.json" "$TARGET/"
 [[ ! -f "$SOURCE/README.md" ]] || cp "$SOURCE/README.md" "$TARGET/"
fi
chown -R root:root "$TARGET"
chmod -R go-w "$TARGET"
if [[ ! -e "$CONFIG/environment" ]]; then
 ADMIN_USERNAME=${ADMIN_USERNAME:-${ADMIN_EMAIL:-admin}} SERVER_IP=${SERVER_IP:-$(hostname -I | awk '{print $1}')} "$NODE" --input-type=module - "$CONFIG/environment" <<'JS'
import {randomBytes} from 'node:crypto';import {writeFileSync} from 'node:fs';
const secret=()=>randomBytes(32).toString('hex');
const password=randomBytes(18).toString('base64url');
const login=process.env.ADMIN_USERNAME.trim().toLowerCase();
if(!(login.includes('@') ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(login) : /^[a-z0-9][a-z0-9._-]{0,63}$/.test(login)) || login.length>254)throw Error('Invalid administrator username or email');
const contents={NODE_ENV:'production',BIND_ADDRESS:'0.0.0.0',PORT:'443',INTERNAL_BIND_ADDRESS:'127.0.0.1',INTERNAL_PORT:'8081',NETFLOW_BIND_ADDRESS:'0.0.0.0',NETFLOW_PORT:'2055',DATABASE_PATH:'/var/lib/accel-radius/nexus.sqlite',TIMEZONE:'Asia/Beirut',ADMIN_USERNAME:login,ADMIN_PASSWORD:password,ENCRYPTION_KEY:secret(),RADIUS_API_TOKEN:secret(),LOCAL_RADIUS_SECRET:secret(),TLS_CERT_PATH:'/etc/accel-radius/tls.crt',TLS_KEY_PATH:'/etc/accel-radius/tls.key',DEMO:'0'};
writeFileSync(process.argv[2],Object.entries(contents).map(([k,v])=>`${k}=${v}`).join('\n')+'\n',{mode:0o640});
writeFileSync('/etc/accel-radius/initial-login',`URL: https://${process.env.SERVER_IP}\nUsername: ${login}\nPassword: ${password}\n`,{mode:0o600});
console.log('Generated administrator login in /etc/accel-radius/initial-login (root only).');
JS
fi
chown root:accel-radius "$CONFIG/environment"
chmod 0640 "$CONFIG/environment"
if [[ ! -e "$CONFIG/tls.key" ]]; then
 server_ip=${SERVER_IP:-$(hostname -I | awk '{print $1}')}
 [[ "$server_ip" =~ ^[0-9.]+$ ]] || { echo 'Set SERVER_IP to a numeric IPv4 address.' >&2; exit 1; }
 openssl req -x509 -newkey rsa:3072 -sha256 -nodes -days 365 -keyout "$CONFIG/tls.key" -out "$CONFIG/tls.crt" -subj '/CN=Nexus RADIUS' -addext "subjectAltName=IP:$server_ip,IP:127.0.0.1,DNS:localhost" >/dev/null 2>&1
 chown root:accel-radius "$CONFIG/tls.key" "$CONFIG/tls.crt"
 chmod 0640 "$CONFIG/tls.key"; chmod 0644 "$CONFIG/tls.crt"
fi
if [[ ! -d "$CONFIG/freeradius" ]]; then
 cp -a /etc/freeradius/3.0 "$CONFIG/freeradius"
 # Only remove symlinks from the newly created private copy.
 find "$CONFIG/freeradius/sites-enabled" -mindepth 1 -maxdepth 1 -type l -delete
 find "$CONFIG/freeradius/mods-enabled" -mindepth 1 -maxdepth 1 -type l ! -name always ! -name pap ! -name chap ! -name mschap ! -name preprocess ! -name attr_filter ! -name expr ! -name expiration ! -name logintime ! -name utf8 ! -name unpack -delete
fi
"$NODE" --env-file="$CONFIG/environment" "$TARGET/scripts/render-radius.mjs" "$CONFIG/freeradius"
chown -R root:freerad "$CONFIG/freeradius"
# Let FreeRADIUS traverse this directory without granting its group access to app secrets.
chmod 0755 "$CONFIG"
chown -R accel-radius:accel-radius "$STATE"
freeradius -C -l stdout -d "$CONFIG/freeradius"
install -m 0644 "$TARGET/deploy/nexus-radius.service" /etc/systemd/system/nexus-radius.service
install -m 0644 "$TARGET/deploy/nexus-freeradius.service" /etc/systemd/system/nexus-freeradius.service
install -m 0755 "$TARGET/deploy/accel-radius-sync" /usr/local/sbin/accel-radius-sync
bash "$TARGET/deploy/update/install-update.sh"
systemctl daemon-reload
systemctl enable --now nexus-radius nexus-freeradius
echo 'Installed Nexus RADIUS. Get the initial login with: sudo cat /etc/accel-radius/initial-login'
echo 'HTTPS dashboard :443; RADIUS UDP1812/1813; NetFlow/IPFIX UDP2055.'
echo 'The dashboard certificate is locally issued. Replace it with your organization certificate for trusted access.'
echo 'Add or edit an access server in NAS settings. Saving validates and applies RADIUS clients automatically.'
