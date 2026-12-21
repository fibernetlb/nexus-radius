# Compact database backups

## Import a PROradius backup

In **Settings → Database Backups → Import**, select a complete PROradius 5.25 MySQL `.sql.gz` dump, choose the record types and select **Preview import**. Use HTTPS. Preview and Apply each upload the complete file to this server. The reader decompresses the data in memory, reads an allowlist of fields and never executes the file as SQL. It accepts up to 64 MiB compressed, 512 MiB expanded and 1 million rows across the six recognized input tables. It requires the standard dump completion marker. A Nexus SQL.gz download is a different format for offline SQLite recovery.

Review new, existing, ignored and conflicting records. Account mappings use the original IDs and existing service plans. Import resellers before or with their subscribers. Import accounts before or with invoices, transactions and receipts so history can link to verified owners. A record without a verified account link may remain visible only to administrators. Existing records and conflicts are skipped. History is immutable. It never changes balances, issues invoices or posts payments. The reserved administrator, authentication credentials, network settings and service definitions are excluded. Set up new account logins separately.

Take a verified recovery copy first. Allow sufficient memory and disk space, and choose a quiet period for a large import. The summary is valid for 15 minutes in the same administrator session. Confirm and choose **Apply import** to add the selected rows in one transaction. If the file, selection or matching records change, preview again. After any interrupted request, preview again to see what remains.

### Optional opening balances

Select the backup first. **Reseller wallets** and **Subscriber wallets** are separate choices and **Select all** leaves them alone. Use only a trusted snapshot with USD balances. Check the date and reconcile the preview against your ledger before confirming. Nexus assumes USD and skips non-USD billing installations. It reads reseller funds from `khreseller.money` and subscriber funds from `khclient.wallet`. It excludes customer invoice balances, credit limits and other wallets. Amounts round to cents with ties away from zero.

Only accounts verified through the source profile mapping qualify. Select the corresponding profiles too if you have not imported them yet. The preview lists up to 100 wallets, prioritizing additions. Credit and debt totals cover **all** proposed openings. Confirm live wallet posting separately to include every proposed amount. Credits become usable immediately. Negative reseller openings record outstanding debt without increasing credit limits. Subscriber debt, zero openings, unsupported amounts, prior openings and wallets with any previous activity are skipped.

Each opening is recorded as a single ledger entry. No sale, payment, transfer or commission is created. Existing wallets are never topped up or replaced. If a balance has changed since a previous migration, reconcile it separately. If the reviewed eligible wallets change before applying, preview again.

## Delete a backup

**Archive** retains a native snapshot on the server. **Delete** removes the selected native snapshot or encrypted daily copy permanently after confirmation. Check the displayed name, date and size. Retain an independent verified copy and the original encryption key in separate protected storage. Active operations, mismatched files or unverified metadata can prevent deletion. The action does not remove the live database, an exported file on a workstation, or another backup.

On a non-demo installation the RADIUS application schedules one encrypted database backup one minute after startup, then every 24 hours. The scheduler checks the latest file after restart. If that snapshot is less than a day old and passes verification, the next backup stays due 24 hours after its creation. The application retries failed jobs after one hour. Jobs run in a background worker with a 15-minute time limit. Check backup status on the administrator dashboard.

## What you can recover

The backup contains a compact, standalone copy of the main SQLite database. The service reads a single committed transaction, including committed changes from the write-ahead log. Automatic encrypted backups copy retained records directly into a bounded in-memory database. They skip transient tables, release the read transaction before rebuilding indexes, then check integrity and foreign keys. These operations leave live data and connected users alone.

The copy keeps users and their documents, resellers, administrator accounts, active MFA and recovery hashes, service plans, NAS and network settings, invoices, payments, credits, subscriptions, schedules, daily and monthly quota usage, billing history, business operations and administrator audits. Additional tables in a custom installation are preserved.

Each new backup omits the following records.

- Dashboard sessions, pending MFA enrollment, login attempt counters, authentication reply diagnostics and security alerts.
- Network sessions, accounting samples, recovery and admission links, per-session accounting timers and queued changes of authorization.
- Hourly usage charts, daily dashboard reports, flow deduplication records and collector statistics.
- The previous backup file catalog and the schedule's last run, result and error.

Separate log databases, raw log files, environment files, TLS keys, system software and older backups are outside the database. After a recovery, sign in again. Fresh accounting from the NAS rebuilds online status. Reconcile current usage and payments before returning a recovered system to service, especially if users stayed connected after the backup time.

## Encrypted automatic copies

The application keeps the newest seven verified daily archives in the private `secure-backups` directory beside the database. The standard path is `/var/lib/accel-radius/secure-backups/`. The service publishes an archive only after reading it back, authenticating it with AES-256-GCM, restoring it in memory and checking the restored database. The worker derives a separate key per file with HKDF-SHA-256 and random salt. It also generates a fresh GCM nonce. Each archive uses the `.nxb` extension and includes an authenticated format version, creation time and size.

**Keep the original application ENCRYPTION_KEY separately in protected storage.** Losing it makes encrypted archives and encrypted application fields unrecoverable. Preserve the matching key for each generation when keys change. Copy verified archives to a separate protected location to survive disk failure. Local retention alone cannot protect against loss of the host.

This feature requires Node.js with SQLite serialization and deserialization, available in Node.js 24.16 or later in the 24.x series. Automatic encrypted backups have no 1 GiB source limit. The compact payload must be smaller than 4 GiB to fit the archive header. Creation budgets four times the compact size plus 128 MiB of available memory. Verification checks for three times the compact size plus 128 MiB and requires a further 512 MiB disk reserve after writing a new archive. Allow space for seven archives and one replacement. The worker fails safely if the system cannot meet these limits. Use encrypted swap or disable swap where local policy requires it.

## Downloadable SQLite snapshots

The manual and configurable scheduled backup actions in Database Backups produce the same compact contents in native `.sqlite` format. These separate actions retain their 1 GiB source limit. This supports existing download and validation workflows. **These files are private and readable as SQLite.** Encrypt them before moving them off the protected system. These actions have their own schedule and retention settings. Existing files and their recorded checksums stay unchanged.

## Download and recover a compressed SQL export

An administrator can select the SQL download on a ready Database Backups row and confirm the export. Use a fresh snapshot for current data. The application verifies the original SQLite file against its recorded size and SHA-256, compacts a private copy again even for older snapshots, then generates a gzip-compressed SQLite script. The filename includes the source application's version and snapshot time in UTC. For example, `Nexus-RADIUS-V1.1.13-2026-12-17-12-00-00.sql.gz` represents a snapshot taken at noon UTC.

**Gzip provides compression only.** The file contains private data and must be protected separately. Keep the matching application encryption key safe for fields that already use encryption. Save the SQL download's SHA-256 from the trusted response header `X-Content-SHA256` or compute and record it immediately on the trusted machine after downloading. The checksum of the original SQLite snapshot is different.

Only recover archives you generated yourself from a trusted Nexus installation. SQL scripts contain executable instructions. Use an isolated recovery host with a compatible [SQLite command-line shell](https://www.sqlite.org/cli.html), Bash, gzip and a private, writable `/recovery` directory. The dashboard SQLite upload validator expects a native database. It cannot restore a SQL script. The following example streams a verified archive into a new database inside a fresh directory. Set the archive path and supply the SHA-256 previously stored separately.

```bash
(
  set -euo pipefail
  umask 077
  archive=/recovery/Nexus-RADIUS-V1.1.13-2026-12-17-12-00-00.sql.gz
  read -r -p 'Previously recorded SQL archive SHA-256? ' expected
  [[ "$expected" =~ ^[a-fA-F0-9]{64}$ ]]
  printf '%s  %s\n' "$expected" "$archive" | sha256sum --check -
  gzip -t -- "$archive"
  work=$(mktemp -d /recovery/nexus-restore.XXXXXXXX)
  db="$work/nexus.sqlite"
  gzip -dc -- "$archive" | sqlite3 -safe -batch -bail -init /dev/null "$db"
  checks=$(sqlite3 -safe -batch -bail -readonly -init /dev/null "$db" \
    'PRAGMA integrity_check; PRAGMA foreign_key_check;')
  [[ "$checks" == ok ]]
  printf 'Recovered and verified %s\n' "$db"
)
```

If any command fails or there is no final verification message, do not use the partial output. Before commissioning an isolated copy, verify the expected schema version, user counts, service plans, invoice totals, and session and quota behavior. Never pipe a dump into a running server's database.

## Verify and recover encrypted archives offline

Use a private, isolated recovery environment with matching software. Work from a copy of the archive owned by the recovery user with mode 0600. Prepare a private environment file of mode 0600 containing only the original ENCRYPTION_KEY assignment. Never pass the key on the command line or store it alongside backups. Replace the example file paths with the protected local recovery paths.

```sh
/usr/local/bin/accel-radius-node --env-file=/private/key.env /opt/accel-radius/src/secure-backups.mjs --verify /recovery/backup.nxb
/usr/local/bin/accel-radius-node --env-file=/private/key.env /opt/accel-radius/src/secure-backups.mjs --recover /recovery/backup.nxb /recovery/restored.sqlite
```

Verification restores the copy in memory. Recovery also creates a new, private SQLite file only after authentication and verification. It refuses to overwrite an existing destination. Protect the recovered file as sensitive data. If writing the output fails, treat any incomplete destination as unusable. Do not point the tool at the active database. Test a recovered copy on a disconnected host and reconcile records before planning a controlled cutover.

The implementation uses [Node.js SQLite serialization](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html#databaseserializedbname) and [SQLite's standalone in-memory deserialization rules](https://www.sqlite.org/c3ref/deserialize.html).
