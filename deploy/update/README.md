# GitHub release updates

The update tool is installed separately from the application tree. It never accesses an accel-ppp machine or changes its configuration. The offline ISO can install these tools without contacting GitHub; no timer is enabled until a repository and mode are configured.

Install the local updater on an existing Ubuntu host:

```sh
sudo bash /opt/accel-radius/deploy/update/install-update.sh
sudo accel-radius-update configure fibernetlb/nexus-radius --mode check
sudo accel-radius-update check
sudo accel-radius-update apply
sudo accel-radius-update status
```

`manual` disables the timer. `check` checks once daily and leaves installation manual. Automatic installation is disabled. The check timer runs at 04:30 server-local time with up to 45 minutes of randomized delay; it never stops services or applies a release. To change the mode, run `configure` again with the same explicitly trusted repository. Configuration is root-owned at `/etc/accel-radius/update.json`; it contains no GitHub password/token. The updater does not run arbitrary branch contents or accept a GitHub token on the command line.

Public releases need no credential. For a private repository, an administrator can place a fine-grained GitHub token with read-only Contents access to that specific repository in `/etc/accel-radius/github-token`, owned by root with mode `0600`. Transfer that file through the administrator's protected channel; never embed it in the ISO, source, command arguments or release assets. The updater sends the token only to `api.github.com`. Private assets are fetched through GitHub's release-asset API, and redirects to GitHub's asset CDN receive no Authorization header. Removing the token file restores anonymous access.

Apply updates during a maintenance period: RADIUS and the web application briefly stop. Before replacing source, the tool verifies the exact GitHub release asset paths, archive SHA256/size and optional GitHub API asset digests. Archive validation rejects traversal, symlinks, hardlinks, devices, duplicate files, runtime databases/secrets, unexpected top-level paths and oversized content. The release must contain the application, its tests and a matching stable semantic version. Syntax and regression tests run as a separate systemd DynamicUser, with its own loopback-only network namespace, private temporary directory, no capabilities, a read-only filesystem and all live application configuration/state/backups explicitly inaccessible. App credentials are not forwarded. Tests never execute as the production `accel-radius` account.

The final backup is taken after both services stop, so it includes every database transaction completed before maintenance. Source, a consistent SQLite snapshot and private FreeRADIUS configuration are retained in a root-only directory under `/var/backups/accel-radius/github-update-*`. The environment file, TLS key/certificate and administrator account credentials are preserved. A second isolated DynamicUser unit migrates a copy of that snapshot, renders and validates a copy of the private FreeRADIUS configuration, and starts the candidate application against a separate copied database for certificate-validated loopback HTTPS health. Its network namespace cannot reach a live NAS. Production paths remain inaccessible; copied credentials enter through a read-only seed mount inside that sandbox, never through test environment variables or command arguments. Root-only seed files and private candidate state are removed when probing ends, with diagnostics retained in the protected backup.

Only after isolated probation passes does the updater activate source and migrate/validate the production configuration while both public services remain stopped. Failures before the first public restart attempt can safely restore the snapshot and previous source, then verify the old services. Immediately before any public restart attempt, a write/exposure barrier permanently disables automatic database rollback for that update. If public startup, its final health check or release-state recording fails, the newest database/source are retained and operator attention is reported. Accepted payments/accounting/flows can never be overwritten with the pre-start snapshot. The protected backup remains available for deliberate recovery after reviewing new writes.

An update does not install new operating-system packages, change service-unit definitions, alter the Node runtime, or self-update the root updater. Those are separate administrator maintenance actions. Release versions must increase; prereleases, drafts and downgrades are ignored/rejected. A newly installed application at `1.0.0` needs a release newer than `v1.0.0` to apply an update.

## Publishing a stable release

Use the exact current source package and run its checks before publishing:

```sh
node --test tests/*.test.mjs
node --test deploy/update/core.test.mjs
node scripts/check.mjs
node deploy/update/build-release.mjs --version 1.0.1 --out /tmp/nexus-v1.0.1
```

Create the GitHub release `v1.0.1` in the configured repository and attach **both** files from that output directory:

- `nexus-radius-update.tar.gz`
- `SHA256SUMS`

The packager sets the archive's `package.json` version without changing the working source, excludes runtime state and emits a deterministic USTAR archive. GitHub auto-generated source-code archives are not update assets. Checksums protect transfer integrity within the explicitly trusted repository; this workflow does not claim independent author signing. Publish only reviewed releases from that repository. Keep its release permissions restricted to the intended maintainers.

Specific stable tags can be requested with `sudo accel-radius-update apply --tag v1.0.1`. `check` and `status` never stop services or modify subscriber/billing data.

## Repository workflow

The intended repository is `fibernetlb/nexus-radius`, with daily checking and manual installation. After that repository exists and its first release is published, configure the host with the command above. An ISO that has not yet been connected to a repository remains fully offline and unconfigured; its administrator can run the same command later.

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
          node --test tests/*.test.mjs
          node --test deploy/update/core.test.mjs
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
