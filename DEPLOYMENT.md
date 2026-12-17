# Deployment guide

## Host preparation

Use a dedicated Ubuntu 24.04 LTS or Debian 12+ host with systemd. Choose its management address and hostname. Addresses in this guide use RFC 5737 documentation ranges and must be replaced for an actual installation.

For an internet-connected installation:

```sh
sudo SERVER_IP=192.0.2.10 bash deploy/install.sh
sudo cat /etc/accel-radius/initial-login
```

For offline installation, follow [deploy/iso/README.md](deploy/iso/README.md). The media installer asks the operator to select the disk, network and Linux account. A new application database starts without operational accounts, NAS definitions or billing history. The web administrator password and application secrets are generated uniquely.

The dashboard uses HTTPS port 443. Its initial TLS certificate is locally issued. Keep `/etc/accel-radius/environment`, the TLS key, initial-login file and database backups protected; do not commit them to a source repository. The installer creates separate `nexus-radius` and `nexus-freeradius` systemd services and preserves the host's firewall configuration.

## Connect a NAS

In **NAS settings**, add an access server or open its **Settings** action. Set the actual NAS address, existing RADIUS secret, CoA port, exporter address and compatible installed shaping profile. Leave the replacement secret blank when keeping an existing secret.

Select **Save & apply**. The dashboard saves the record, validates a staged client configuration and applies it automatically. A client-address or shared-secret change briefly restarts only the local RADIUS service. Failed activation restores the previous client configuration. Saved NAS records remain available with **Check status** and **Retry apply**; no shell command is required.

Synchronizing clients changes this RADIUS host only. Configure RADIUS authentication/accounting, accepted CoA sources and flow export on the appropriate network equipment through the operator's normal change process.

Permit administrative HTTPS only from the management network and RADIUS/flow traffic only from the intended NAS/exporter sources. Keep the internal policy API on loopback. Verify that unsampled flows expose subscriber addresses at the chosen observation point. Confirm successful authentication, fresh accounting, traffic attribution, quota exemptions and policy acknowledgements before enabling subscriber service.

## Operating configuration

Create service plans, billing/quota settings, resellers and subscribers through the dashboard. Record prepaid payments with unique manual references. Existing paid invoice snapshots remain unchanged by plan edits. Use Settings for the global billing currency, grouped quota-unit convention and daily reset timezone.

For a NAS with a dedicated pool named `expired`, enter the pool's IPv4 CIDR in **NAS settings → Expired subscriber subnet**. Leave the field blank to retain expiry rejection on that NAS. Reserve the subnet exclusively for the expired pool and configure the NAS's routes and traffic restrictions for it.

An otherwise eligible expired subscriber can authenticate using the normal credentials and receives `Framed-Pool = expired` in place of their usual address assignment. Service shaping and online time limits still apply. Nexus checks the allocated address in authenticated accounting before allowing an expired session to stay connected. An expired session lasts up to one hour. After renewal, the subscriber receives the regular address policy on their next login.

The private environment and persistent state live outside `/opt/accel-radius`. Keep the encryption key with protected backups; it is required to recover encrypted subscriber/NAS secrets. Never reuse example or test credentials for operations.

## Administrator security

Open **Security** in either dashboard. Enroll each administrator separately, verify the first authenticator code and store the recovery codes offline. Enabling MFA or changing a password ends existing sessions. Replace previously shared passwords and use unique credentials on each system. The alert list records repeated unsuccessful dashboard logins, rate limits, successful sign-in after repeated failures and recovery-code use. Alerts stay local and are visible only to administrators. Marking them as read is shared between administrators.

On a supported Ubuntu RADIUS host use **Review restrictions** over a direct HTTPS connection on TCP 443. Verify the client address and every registered NAS and exporter. Keep independent console access available, include your own management network and test a new browser connection during the 90-second HTTPS preview. Confirmation also restricts RADIUS UDP 1812/1813 and NetFlow UDP 2055. A preview times out automatically. Existing firewall rules remain in effect. This control needs nftables, a standard port layout and at least one NAS. Repeat the review after changing registered addresses. Ubuntu unattended security updates require the unattended-upgrades package and APT timers. The control preserves existing package origins and disables unattended reboots. It does not install Nexus releases or configure a remote NAS.

SQLite values use statement bindings and structural choices use application-defined identifiers. On supported Node.js versions a runtime authorizer also restricts database operations after startup migrations. See Security for runtime status. For development follow the [OWASP SQL guidance](https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html). Check the full deployment against [OWASP ASVS](https://asvs.owasp.org/) before production and after material changes.

## Backups

Read [compact encrypted backups and offline recovery](deploy/SECURE-BACKUPS.md). Use Node.js 24.16+ with SQLite serialization. The application verifies compact encrypted backups daily on the same host and keeps seven copies. Store another copy off the server and protect the server encryption key separately. Database Backups offers compact SQLite and compressed SQL downloads for offline restoration. Treat both as private, readable data. The deployment rollback copy and the administrative full backup command below remain complete snapshots.

The consistent backup command accepts a new destination and refuses to overwrite it:

```sh
sudo /usr/local/bin/accel-radius-node --env-file=/etc/accel-radius/environment \
  /opt/accel-radius/scripts/backup.mjs /var/backups/accel-radius/manual/snapshot.sqlite
```

Store application source/version, the protected environment, private FreeRADIUS configuration and TLS material with an operator-controlled recovery procedure. Test recovery in an isolated environment. A database restore must account for transactions accepted since that snapshot.

## Update checks

The native and offline installers configure the public release repository, daily checks and local update service automatically. Sign in as an administrator and open **Updates**. Use **Check for updates**, then **Update** and confirm to install the displayed release. The dashboard reconnects to the persistent task after its services restart. Resellers cannot check or install server updates.

The command line is optional:

```sh
sudo accel-radius-update status
sudo accel-radius-update check
```

Stable updates are installed manually during maintenance with `sudo accel-radius-update apply`. Automatic installation is disabled. Candidate tests and migration/HTTPS probation are isolated from live state. Pre-exposure failures can restore the protected snapshot; after any public restart attempt, automatic database rollback is forbidden so newly accepted payments and usage are preserved. See [deploy/update/README.md](deploy/update/README.md) for complete behavior and release-asset requirements.

## Verification

Run the source tests and offline-media contract checks before release. A built ISO's checksum and boot structures do not by themselves prove a complete installation: validate it in an isolated BIOS/UEFI virtual machine and confirm first boot, the unique administrator login, HTTPS and RADIUS service health. Keep per-host results, addresses and backup inventories in a private operations record.
