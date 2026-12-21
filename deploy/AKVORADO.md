# Optional Nexus session reports

This release installs no job, listener, database grants, certificates or activation file. Running node scripts/akvorado-export.mjs alone performs no work. The script is independent of NetFlow, CoA, authentication and billing. Run only on a trusted reporting host under a separate restricted identity after explicit approval.

## Activation contract

The one-shot job requires --publish followed by a root-owned JSON configuration file that is not writable by group or others. Keep configuration and key material outside the application tree. The file supplies enabled (true), database (path to an authorized consistent SQLite reporting snapshot), nas (one historical IPv4 NAS), start and end (UTC epoch seconds, exclusive end, maximum one hour, ending at least three minutes ago), receiver (approved private 192.168.x.x collector IP), and paths ca, cert and key for mutual TLS. Use a private CA and a certificate with an IP subject alternative name. No credentials are included.

Each job additionally requires coverageVerified and addressHistoryVerified set to true by the trusted reporting operator for that exact window and snapshot. Do not set these as permanent defaults. Before approving a batch, independently verify full retention and ingestion through the window, including earlier open sessions, stable NAS mapping, absence of unrecorded address reuse and continuous framed IP ownership. The database alone cannot certify these facts. Do not use compact backups. No production snapshot provisioning or receiver is included.

## Data contract

One source namespace per NAS, all relevant owners, no username filter. The script checks the original Access-Accept binding and accounting samples. An unverified overlap, missing identity, sample gap over 180 seconds, reset inside a sampled interval or ambiguous ownership blocks the batch. No extrapolation past last_seen. Missing evidence must remain unknown.

The JSON object contains schema 2, complete, coverage_start_us, coverage_end_us and sessions. Session fields are username, nas, ip, sid, start_us, end_us and verified. Times are UTC integer microseconds clipped to the declared interval. The receiver must bind the client certificate to the source and NAS. HTTPS PUT /nexus-sessions/{SHA256-of-body}.json on port 443 requires create-only storage and HTTP 201. Preserve prior versions and validate both sources and reverse ownership before use. Never replace all history with a single window. No redirects or automatic retries. A failed delivery requires a separate review.
