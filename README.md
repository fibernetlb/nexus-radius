# Nexus RADIUS for accel-ppp

Native Linux RADIUS administration, prepaid billing, reseller access, daily fair usage and NetFlow/IPFIX usage accounting. Node.js 24, FreeRADIUS 3.2 and SQLite are used without Docker or npm runtime dependencies.

## Capabilities

- PAP, CHAP-MD5 and FreeRADIUS MS-CHAP authentication with encrypted subscriber secrets.
- RADIUS authentication/accounting, acknowledged CoA and Disconnect delivery.
- Prepaid service periods, manual payments, immutable paid-invoice snapshots and audited renewals.
- Reseller accounts scoped to their own subscribers, sessions and invoices.
- Daily FUP, optional monthly FUP, refill credits, usage counters and scheduled bandwidth rules.
- Unsampled NetFlow v5/v9 and IPFIX collection with registered exporters and session/IP attribution.
- IPv4/IPv6 remote-subnet quota exclusions with separately visible bypass usage.
- Service catalogue imports, complete profile editing, static-IP rentals and a bulk table editor.
- HTTPS administration, protected sessions, origin checks, login throttling and audit records.

The repository's service-catalogue fixture is synthetic test data. Operational accounts, prices, network addresses and policies are supplied by each operator.

## v1.1.0 Reference interface

The header style chooser preserves the Clearline interface and adds Reference
style with 67 menu entries, 11 user tabs and 13 preference tabs. Both styles use
the same native data and permissions. See [Reference interface](docs/REFERENCE-INTERFACE.md)
for the workflows, access rules, telemetry and integration boundaries.

Reference add/renew flows for users assigned to a reseller show a quote before
confirmation and automatically debit that reseller's funded wallet. Insufficient
funds prevent the purchase. Direct subscriber creation and the existing manual
invoice/payment workflow remain available. External providers remain disabled
until an operator configures a supported adapter; saved settings alone do not
activate them.

Release validation includes application tests and native Linux smoke checks for
RADIUS authentication/accounting, billing and post-authentication audit records.
These checks use isolated fixtures and do not assert production deployment.
For the first v1.0.5 to v1.1.0 upgrade, the host administrator must install and
verify the reviewed trusted updater helpers, including the system worker, before
starting the dashboard update. Later routine checks retain the workflow below.

## Install on a dedicated Linux host

Supported targets are Ubuntu 24.04 LTS or Debian 12 and later, with systemd. The native installer downloads packages from the distribution repositories and Node.js from its official release server. Use the offline media build described in [deploy/iso/README.md](deploy/iso/README.md) when internet access will be unavailable.

```sh
# 192.0.2.10 is a documentation-only example. Supply your own host address.
sudo SERVER_IP=192.0.2.10 bash deploy/install.sh
sudo cat /etc/accel-radius/initial-login
```

Open the generated HTTPS URL on port 443. The installer creates an `admin` account with a unique initial password and independent application secrets. It leaves the Linux/root login unchanged. The initial certificate is locally issued; use an organization-trusted certificate for normal browser trust.

The application runs as the `accel-radius` system account. The installer creates its own FreeRADIUS configuration and refuses to replace an already active unrelated RADIUS service. Host firewall rules remain operator managed.

See [DEPLOYMENT.md](DEPLOYMENT.md) for installation, operating checks and backup commands. Environment variable examples in [.env.example](.env.example) contain placeholders only.

## Configure a network

1. Create service plans and set the global billing currency, quota-unit convention and daily reset timezone in Settings.
2. Open NAS settings and add the NAS and actual flow-exporter source addresses. Supply the existing shared secret, CoA port and compatible installed shaper profile.
3. Select **Save & apply**. The dashboard validates and applies this host's RADIUS clients automatically and shows Applied or a recoverable pending state.
4. Create reseller or direct subscriber accounts, issue prepaid invoices and record manual payments.
5. Add optional remote-subnet quota exclusions in Quota bypass.
6. Verify authentication, accounting, flow attribution and acknowledged policy changes before providing subscriber access.

NAS RADIUS/CoA configuration and NetFlow export are separate operator tasks. The dashboard applies clients on the RADIUS host without logging into or reconfiguring accel-ppp. Usage attribution requires unsampled flows at one observation point with subscriber addresses visible before NAT.

| Listener | Purpose |
| --- | --- |
| TCP443/TLS | Administration and API |
| UDP1812/1813 | RADIUS authentication and accounting |
| UDP2055 | NetFlow/IPFIX collection |
| Loopback TCP8081 | Internal FreeRADIUS policy API |
| Configured NAS CoA port | Outgoing CoA/Disconnect; the protocol default is 3799 |

## Services and billing

List services provides search, saved prices and expandable shaping details. Select a service name for its Info/Quota editor. Add service and Table editor are page actions. The bulk editor compares service rows under setting-group tabs and saves all dirty services in one atomic operation, including edits hidden by tabs or filters. Validation and revision conflicts retain drafts.

A manual payment extends service once from the later of payment time or the current expiry. Calendar-month terms retain local day/time where possible and clamp to the final day of shorter months. Existing invoices keep their issued amount, currency and term snapshots when a plan changes.

Quota exclusions affect newly collected traffic and do not exempt traffic from connection-speed limits. Daily FUP selects the highest reached threshold and resets in the configured daily timezone. Monthly FUP and explicit schedules retain their own calendar rules. The effective policy also accounts for refill credits, counters and matching schedules.

The standard shaping profile uses `Filter-Id="download/upload"`. The optional `dashboard-split` compatibility profile requires a matching custom NAS shaper and keeps upload unlimited. Profile/group behavior must match the selected NAS implementation. Extra pending groups are stored for compatible implementations and are not silently sent to an incompatible shaper.

See [SERVICE_IMPORT.md](SERVICE_IMPORT.md) for catalogue import semantics and [CONTRACT.md](CONTRACT.md) for API/model details.

## GitHub updates

Native and offline installations configure [fibernetlb/nexus-radius](https://github.com/fibernetlb/nexus-radius) and daily release checks automatically. Administrators can open **Updates** in the dashboard, choose **Check for updates**, then **Update** and confirm the displayed release. No terminal commands or additional settings are required.

The update runs independently of the dashboard, verifies the release, backs up the current installation and restarts its services. Progress and the final result remain available when the dashboard reconnects. RADIUS and the dashboard briefly pause during installation. Daily checks do not install releases automatically.

The command line remains available for administrators who prefer it:

```sh
sudo accel-radius-update check
sudo accel-radius-update status
# Run separately during a maintenance period:
sudo accel-radius-update apply
```

Automatic installation is disabled. Updates verify the archive and checksums, run isolated candidate checks and keep protected backups. A failure after any public restart attempt retains the newest database, preserving subsequently accepted transactions. Private repository access, release packaging and the publishing workflow are documented in [deploy/update/README.md](deploy/update/README.md).

## Verify source

```sh
node scripts/check.mjs
node --test tests/*.test.mjs
node --test deploy/update/core.test.mjs
node --test deploy/iso/tests/offline-contract.test.mjs
```

Linux integration checks are available through `scripts/native-smoke.mjs`; those require an installed private FreeRADIUS configuration and use temporary databases and loopback peers. Test fixtures and demonstration data must remain separate from operational state.

The source bundle contains application code and synthetic examples. Credentials, operational databases and deployment histories are provisioned independently.
