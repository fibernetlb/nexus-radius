# Offline Ubuntu appliance bootstrap

These files bootstrap a **fresh Ubuntu24.04 amd64 installation**. They do not update an existing RADIUS machine, contact a NAS, copy live credentials, or download packages. The separate ISO builder supplies the Ubuntu installer, signed distribution package closure and verified official Node24 archive.

## Media contract

The ISO contains this directory:

```text
/cdrom/nexus/
  SHA256SUMS
  app.tar.gz
  node.tar.xz
  install-offline.sh
  appliance-setup.mjs
  nexus-appliance-setup.service
  appliance.conf                 # optional
  debs/Packages
  debs/Packages.gz
  debs/manifest.json
  debs/*.deb
```

`SHA256SUMS` must list every archive, support script/unit, optional configuration file, package index/manifest and DEB. Filenames use paths relative to this directory. The installer checks all checksums and rejects unlisted DEBs, nonlocal package-index paths, escaping paths, symlinks in application archives and runtime database/key files. The ISO's separately published hash authenticates the complete delivered artifact; the internal checksums detect corruption and missing assets.

`app.tar.gz` contains one `accel-radius/` root with the application source, public files, deployment units and scripts. It must include `src/server.mjs`, `scripts/render-radius.mjs` and the ordinary deployment units. It must exclude live `.env` files, data directories, databases, private keys, package caches, `node_modules`, `.git`, and ISO build/download working assets. A source `.env.example` is permitted. The installer copies this application to `/opt/accel-radius` with root ownership and read-only access for service users.

`node.tar.xz` is a checksum-verified official stable `node-v24.*-linux-x64.tar.xz`, renamed for the bundle. Only its regular `bin/node` member is installed as `/usr/local/bin/accel-radius-node`. Its version, operating system and architecture are checked after extraction.

APT requests `freeradius`, `freeradius-rest`, `freeradius-utils`, `ca-certificates`, `openssl`, `xz-utils` and `iproute2` from the verified local file repository. It resolves dependencies against the target's installed Ubuntu base, preserves already installed root packages with `--no-upgrade`, and forbids removals. It does not explicitly install every bundled library. This prevents an unrelated bundled library upgrade from breaking the base system's exact-version dependencies.

The package collector must run with Linux APT and `--target-status /path/to/captured-target-status`, using the complete `/target/var/lib/dpkg/status` captured from the exact Ubuntu installation before adding appliance packages. It records that file's SHA256 and installed package count in `debs/manifest.json`. This is build provenance, not a strict runtime hash gate: operator-selected SSH or locale packages may legitimately change the final target. An empty-status or Python candidate plan cannot pass the release-media validation in `prepare-payload.py` or `build-iso.py`. Those checks also reject altered indexes/DEBs, nonlocal index paths, missing package coverage and stale DEBs from an earlier plan.

Installation isolates APT configuration, preferences, source lists, package lists and cache. Its only source is `file:/opt/nexus-install/debs`; the local index refresh and package copy require no network. File transport remains enabled so APT can fill its private cache. There are no remote sources or online fallback. Maintainer service starts are temporarily denied, and the original `policy-rc.d` is restored even on failure.

## Autoinstall late command

Copy the complete bundle into the installed filesystem, then run the installer inside that target:

```sh
mkdir -p /target/opt/nexus-install
cp -a /cdrom/nexus/. /target/opt/nexus-install/
curtin in-target --target=/target -- bash /opt/nexus-install/install-offline.sh /opt/nexus-install
```

This script is for a dedicated, fresh target. It refuses an existing application, encryption environment or database. It does not call the ordinary `deploy/install.sh`, which intentionally supports online native installation. The stock `freeradius.service` is disabled/masked to avoid conflicting listeners. The appliance enables `nexus-appliance-setup`, `nexus-radius` and `nexus-freeradius` instead.

If the verified application contains `deploy/update/install-update.sh`, the installer calls it with `--offline`. The hook tolerates a missing bootstrap environment and installs local dashboard update control without network access. Fresh appliances use `fibernetlb/nexus-radius`, with the daily check timer and broker enabled for boot. Existing valid repository/mode choices are preserved. The worker is never enabled as a boot task: a release installs only after an administrator clicks Update. Online checks happen after installation when networking is available.

## Network and timezone configuration

The Ubuntu installer configures the hostname and network (DHCP or the operator's static configuration). An optional verified `appliance.conf` is installed as a root-only systemd environment file:

```ini
APPLIANCE_TIMEZONE=Asia/Beirut
# Optional IPv4 that must actually be assigned to this machine:
# SERVER_IP=192.0.2.10
```

Without `SERVER_IP`, setup prefers the IPv4 on the default-route interface, then the first usable non-loopback interface. It does not assume the existing server's address. Loopback, multicast, unspecified and IPv4 link-local addresses are excluded. If no usable IPv4 is ready, setup exits without generating credentials and systemd retries every15seconds. Configure the network locally if DHCP is unavailable; no Internet connection is needed.

At each boot, the setup prerequisite checks the actual hostname/address before the application starts. A managed local certificate contains the primary IPv4, other assigned IPv4s, loopback, hostname and localhost. If its addresses/hostname change or expiry approaches, it is regenerated locally. The dashboard uses standard HTTPS443. This is a local certificate, so clients must trust it or the operator must install a trusted certificate. To manage TLS independently, remove `/etc/accel-radius/appliance-managed-tls` before replacing both certificate and key; setup then preserves the custom pair.

## First boot and credentials

First boot generates an independent random admin password, encryption key, internal API token and loopback RADIUS secret. The username is `admin`; there is no shared/default admin password. Secrets are never printed to the journal or embedded in the ISO. The initial login is stored root-only:

```sh
sudo cat /etc/accel-radius/initial-login
sudo cat /etc/accel-radius/appliance-status
```

The bootstrap environment is root:`accel-radius`0640. The login file is root-only0600. TLS private keys are root:`accel-radius`0640; generated FreeRADIUS configuration is root:`freerad`. The app runs as its existing restricted `accel-radius` system user with only low-port binding capability. Changing a web account later does not reset that account on reboot. The stored initial password may consequently be obsolete after an operator changes it.

The initial database is **blank**: no services, subscribers, resellers, invoices, payments or NAS registrations. No source server's secret, address, users or seven-service catalogue is activated. Add plans and register the actual NAS/exporter through the UI, then run `sudo accel-radius-sync`. That command changes only this appliance's private FreeRADIUS configuration.

Ports: HTTPS TCP443, RADIUS UDP1812/1813, NetFlow/IPFIX UDP2055, and loopback-only internal API TCP8081. Existing host firewall policy is not modified. No accel-ppp installation is changed or redirected by this ISO.

## Verification

Run the platform-independent bootstrap/contract tests:

```sh
node --test deploy/iso/tests/offline-contract.test.mjs
node --check deploy/iso/appliance-setup.mjs
bash -n deploy/iso/install-offline.sh
python3 deploy/iso/tests/offline-repository.test.py
```

The ISO builder must additionally verify checksum completeness, offline DEB resolution, Bash syntax/systemd units, and boot a VM with its Internet access disconnected. Verify first boot, unique credentials on separate installations, certificate SANs for that VM's actual IPv4, blank database counts, HTTPS health, both RADIUS units and offline package installation. Source-level contract tests do not replace that full boot test.
