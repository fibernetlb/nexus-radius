# Service catalogue imports

The importer accepts operator-supplied service definitions and reference settings. Repository fixtures are synthetic examples for regression testing; they do not identify an operating network or its commercial catalogue.

## Preview and apply

```sh
# Preview validates and displays intended create/update actions.
sudo /usr/local/bin/accel-radius-node --env-file=/etc/accel-radius/environment \
  /opt/accel-radius/scripts/import-services.mjs /secure/path/catalogue.json

# Apply the reviewed catalogue atomically.
sudo /usr/local/bin/accel-radius-node --env-file=/etc/accel-radius/environment \
  /opt/accel-radius/scripts/import-services.mjs /secure/path/catalogue.json --apply
```

The importer authenticates an application administrator and validates the complete bundle before writing. Source host/service identity and content hashes make an identical reimport idempotent. Existing local plan IDs remain stable. An unchanged source preserves local edits; a changed source conflicts with an existing local override rather than replacing it silently.

Use a protected operator-controlled input file. It should contain service definitions and the supported reference fields, excluding credentials, subscribers, payment records and unpublished drafts.

## Billing and quota semantics

Source `default-price` supplies the imported invoice price; a separate source `service-price` remains reference metadata. Imported service periods use explicit days or calendar-month terms. Calendar renewals extend from the later of payment time or current expiry, preserving local time and clamping the day when necessary. Invoices retain issued amount/currency/term snapshots.

Daily thresholds use a defined MB conversion. The application-wide quota convention and daily reset timezone apply through Settings. The highest reached threshold supplies the selected daily profile, including at equality. Do not infer that each successive profile must have a lower basic rate; imports preserve validated source values.

## Policy fidelity

Normalized settings retain the base profile, daily FUP stages, ordered repeated Cisco attributes and source identity/hash. The selected policy preserves compatible basic rates, group/per-flow limits, shared totals/membership and supported queue settings. Pool names may contain spaces. Omitted stage DNS values can inherit base defaults; explicit local omissions remain omissions. A subscriber-specific static address or pool takes precedence over a plan default.

The standard and optional compatibility shaping profiles require matching NAS support. The `dashboard-split` compatibility profile keeps upload unlimited. Additional pending groups are stored separately until supported by the NAS implementation.

Global imported QoS/bypass rules, pool definitions and source clock information are reference settings. Importing them does not create NAS pools, install Linux shaping rules or grant quota exemptions. Remote-subnet quota exclusions remain explicit Quota bypass rules.

## Local editing and verification

The Info/Quota editor and Table editor use the same service definitions. Edits regenerate derived RADIUS fields from validated settings. Revision checks prevent stale overwrites; failed validation/conflicts retain drafts. Invoice snapshots and original import provenance remain intact.

The source tests cover ordered attributes, inheritance, calendar billing, threshold selection and atomic/idempotent import behavior using synthetic fixtures. A native isolated check can additionally validate a reviewed operator catalogue through loopback FreeRADIUS:

```sh
sudo /usr/local/bin/accel-radius-node /opt/accel-radius/scripts/native-smoke.mjs \
  --catalogue /secure/path/catalogue.json
```

This command requires the private FreeRADIUS configuration to be installed. Keep operational catalogue exports and per-host verification results outside the public source tree.
