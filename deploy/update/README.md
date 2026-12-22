# GitHub release updates

Open **Updates** in the administrator dashboard. **Check** reads the latest stable release. **Update** installs the displayed version only after you click it. Fresh native and offline installations automatically use `fibernetlb/nexus-radius` and enable daily checks; there is no repository setup step. Daily checks never install a release. Existing valid repository/mode settings are preserved.

An update briefly stops the dashboard and RADIUS services. Its task runs independently, so closing the page, refreshing it, or restarting the dashboard does not cancel or duplicate an accepted request. Reopen Updates to see the persisted task result. Root-only backups remain available for recovery. The update tool never accesses or changes an accel-ppp machine.

For an older installation that does not yet have dashboard update control, install the local reviewed tools once:

```sh
sudo bash /opt/accel-radius/deploy/update/install-update.sh
```

The dashboard is the normal control. Root administrators can also use:

```sh
sudo accel-radius-update check
sudo accel-radius-update apply
sudo accel-radius-update status
```

`manual` disables the timer. `check` checks once daily and leaves installation manual. Automatic installation is disabled. The check timer runs at 04:30 server-local time with up to 45 minutes of randomized delay; it never stops services or applies a release. To change the mode, run `configure` again with the same explicitly trusted repository. Configuration is root-owned at `/etc/accel-radius/update.json`; it contains no GitHub password/token. The updater does not run arbitrary branch contents or accept a GitHub token on the command line.

Public releases need no credential. For a private repository, an administrator can place a fine-grained GitHub token with read-only Contents access to that specific repository in `/etc/accel-radius/github-token`, owned by root with mode `0600`. Transfer that file through the administrator's protected channel; never embed it in the ISO, source, command arguments or release assets. The updater sends the token only to `api.github.com`. Private assets are fetched through GitHub's release-asset API, and redirects to GitHub's asset CDN receive no Authorization header. Removing the token file restores anonymous access.

The web application keeps its existing unprivileged account and capabilities. It connects to a root-owned Unix socket; Linux peer credentials admit only the application UID or root. The broker exposes fixed status/check/apply operations and accepts no shell command, URL, branch, repository change, token or filesystem path. An apply request must name the exact cached available stable version and supply a UUID. Accepted UUIDs and jobs persist in a root-only journal, so retries return the same task; concurrent tasks and the normal CLI share the existing updater lock. A separate static systemd worker runs the fixed CLI command outside the dashboard and broker service groups. The dashboard receives only allowlisted phases and constant messages, never raw privileged diagnostics or secrets.

Apply updates during a maintenance period: RADIUS and the web application briefly stop. Before replacing source, the tool verifies the exact GitHub release asset paths, archive SHA256/size and optional GitHub API asset digests. Archive validation rejects traversal, symlinks, hardlinks, devices, duplicate files, runtime databases/secrets, unexpected top-level paths and oversized content. The release must contain the application, its tests, update helpers and a matching stable semantic version. Syntax and regression tests, including real Unix-socket broker tests, run as a separate systemd DynamicUser, with its own loopback-only network namespace, private temporary directory, no capabilities, a read-only filesystem and all live application configuration/state/backups explicitly inaccessible. App credentials are not forwarded. Tests never execute as the production `accel-radius` account.

The final backup is taken after both services stop, so it includes every database transaction completed before maintenance. Source, a consistent SQLite snapshot and private FreeRADIUS configuration are retained in a root-only directory under `/var/backups/accel-radius/github-update-*`. The environment file, TLS key/certificate and administrator account credentials are preserved. A second isolated DynamicUser unit migrates a copy of that snapshot, renders and validates a copy of the private FreeRADIUS configuration, and starts the candidate application against a separate copied database for certificate-validated loopback HTTPS health. Its network namespace cannot reach a live NAS. Production paths remain inaccessible; copied credentials enter through a read-only seed mount inside that sandbox, never through test environment variables or command arguments. Root-only seed files and private candidate state are removed when probing ends, with diagnostics retained in the protected backup.

Only after isolated probation passes does the updater activate source and migrate/validate the production configuration while both public services remain stopped. Failures before the first public restart attempt can safely restore the snapshot and previous source, then verify the old services. Immediately before any public restart attempt, a write/exposure barrier permanently disables automatic database rollback for that update. If public startup, its final health check or release-state recording fails, the newest database/source are retained and operator attention is reported. Accepted payments/accounting/flows can never be overwritten with the pre-start snapshot. The protected backup remains available for deliberate recovery after reviewing new writes.

After public health succeeds, the trusted current updater atomically refreshes a fixed list of verified updater helper files and their units. It reloads systemd and restarts only the broker; the active worker remains running to record its result. App service privileges, the Node runtime and operating-system packages are not changed. Release versions must increase; prereleases, drafts and downgrades are ignored/rejected.

## Publishing a stable release

Use the exact current source package and run its checks before publishing:

```sh
node --test
node scripts/check.mjs
node deploy/update/build-release.mjs --version 1.0.2 --out /tmp/nexus-v1.0.2
```

Create the GitHub release `v1.0.2` in the configured repository and attach **both** files from that output directory:

- `nexus-radius-update.tar.gz`
- `SHA256SUMS`

The packager sets the archive's `package.json` version without changing the working source, excludes runtime state and emits a deterministic USTAR archive. GitHub auto-generated source-code archives are not update assets. Checksums protect transfer integrity within the explicitly trusted repository; this workflow does not claim independent author signing. Publish only reviewed releases from that repository. Keep its release permissions restricted to the intended maintainers.

Specific stable tags can be requested with `sudo accel-radius-update apply --tag v1.0.1`. `check` and `status` never stop services or modify subscriber/billing data.

## Repository workflow

The default public repository is `fibernetlb/nexus-radius`. Fresh installations enable its daily check timer and local dashboard broker without contacting GitHub during offline installation. Actual checks require network access after boot. Installation still requires the administrator's explicit Update action. Root administrators can select another trusted repository or disable daily checks through the CLI; those choices survive reinstalling the local helpers.

The following workflow can be reviewed and saved as `.github/workflows/release.yml` in that repository. It tests source on a pushed stable tag, builds the two updater assets and publishes the matching release. The two GitHub actions are pinned to their reviewed official release commits. Only the publishing step receives the short-lived repository workflow token; that credential is never sent to the RADIUS host or included in the ISO.

```yaml
name: Stable RADIUS release
on:
  push:
    tags: ['v*']
permissions:
  contents: write
concurrency:
  group: release-${{ github.ref }}
  cancel-in-progress: false
jobs:
  release:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: '24'
      - name: Validate source and updater
        run: |
          node scripts/check.mjs
          node --test
      - name: Build stable update assets
        run: node deploy/update/build-release.mjs --version "${GITHUB_REF_NAME#v}" --out "$RUNNER_TEMP/release-assets"
      - name: Publish release
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          gh release create "$GITHUB_REF_NAME" --verify-tag --title "Nexus RADIUS $GITHUB_REF_NAME" --generate-notes \
            "$RUNNER_TEMP/release-assets/nexus-radius-update.tar.gz" "$RUNNER_TEMP/release-assets/SHA256SUMS"
```

References checked for this workflow and private asset support: [official checkout release](https://github.com/actions/checkout/releases/tag/v7.0.1), [official setup-node release](https://github.com/actions/setup-node/releases/tag/v7.2.0), and [GitHub release asset API](https://docs.github.com/en/rest/releases/assets).

The public HTTPS check allows 120 seconds for startup and 10 seconds of inactivity per request. Each retry uses a fresh connection with certificate verification. A timeout still leaves the newest production database in place. After a later successful update, superseded health request timeouts participate in normal rotation. The updater verifies the three newest recovery copies before deleting older eligible copies. Other startup errors remain protected.

Starting with 1.1.78, successful updates and daily checks schedule rotation verification after 90 seconds using a separate low-priority systemd job limited to 50% of one CPU and 32 MiB/s of disk reads. A successful SQLite check can be reused for seven days while file identity, size and timestamps match. The previous updater handles the first upgrade. NetFlow reception uses a separate thread with a bounded queue of up to 16 MiB or 16,384 packets. Sustained overload can still cause loss. No host receive-buffer settings are changed.
