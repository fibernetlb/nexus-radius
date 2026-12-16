# Restricted NAS live traffic API

These are additive, separately reviewed components. They do not install
themselves. Do not copy the original NAS application source, site certificates,
passwords or private configuration into this release directory. No SSH account,
SSH key, root password, legacy NAS administrative password or broad API proxy
is used.

The NAS add-on is compiled into the existing dashboard after reviewing an exact
main.go integration recipe. Add `nexus_live_api.go`, `nexus_live_agent.go` and the
native browser module under web/. The early `--nexus-api-agent` main branch calls
`runNexusAPIAgent(onlineReadSessions, pingSubscriber, captureSubscriberTorch)` and
returns before every legacy startup mode. The regular dashboard constructs one
`newNexusLiveAPI(onlineReadSessions, nexusConfigProxy(nexusAgentSocket))`, runs its
loop, registers its browser route with the existing CSRF token, builds
`securedLegacy = managementAccess(auth(...))` and serves `nexus.wrap(securedLegacy)`.
Only the dedicated API namespace uses its own source restriction; every legacy
and browser route retains the original management ACL unchanged.

Do not restart or modify the existing privileged configuration agent. The new
helper never constructs its apply engine, invokes its recovery, or publishes
local PPP users. The separate nas-api-agent service/socket use the same new NAS
binary with only the early helper flag. Its exact existing root-controlled
binary path and root-owned dashboard unit must be verified before activation.

NAS private configuration is `/var/lib/isp-nexus-api/config.json`, a root-owned,
single-link regular file mode0640, readable by the dashboard's existing
isp-config group. Its root-controlled parent is mode0750. Fields are schema1,
username, salt (32-byte hex), password_hash (PBKDF2-HMAC-SHA256 32-byte hex),
iterations (100000–500000), allowed_source (one canonical numeric RADIUS host),
enabled (boolean) and dashboard_unit (`isp-dashboard.service`). Provision the
initial strong dedicated account privately; never place a password in argv or
print the private configuration. This account authorizes only `/nexus-api/v1`.
It is distinct from the existing NAS browser administrator. Browser credential
changes affect only this new file, use fresh salt and preserve the hash when a
new password is blank. Source, unit binding and existing NAS settings cannot be
changed by that route.

The NAS browser's GET/PATCH `/api/nexus-live-traffic` remains behind its existing
administrator Basic authentication. PATCH also requires its existing CSRF
header. Save either `{enabled}` or `{api_username,api_password?}`. The dedicated
remote API requires HTTPS, its own Basic account and the configured TCP peer IP;
forwarded headers never authorize it. Remote routes are GET `/status`, GET
`/counters`, PATCH `/settings` with `{enabled}`, and POST `/ping` or `/torch` with
only `{instance,sid,username}`. No arbitrary command, IP, interface, VLAN, packet
filter, disconnect, legacy configuration action or raw output is accepted.

The root helper uses socket activation and kernel peer PID/UID. The peer must
be root or the current systemd MainPID of the exact existing dashboard unit,
with stable monotonic process-start metadata and its expected root-controlled
ExecStart path/argv. Readable process metadata adds contradiction checks. A
dynamic UID or group membership alone never authorizes the peer. No ptrace
capability is needed. Test this positive path with the actual hardened units.

Counters use one shared batch of fixed read-only session commands over existing
loopback CLI ports2001–2038, concurrency4, per-call200ms and overall850ms
deadlines. Identity and raw counters come from the same CLI session row; an
interface-generation check brackets each batch. Only `/counters` renews the
four-second demand lease. Status and preferences do not keep CLI polling hot.
Disabled or idle collection does not modify PPP, shaping, RADIUS or usage.

The RADIUS collector has its own unprivileged account/group, not membership in
the application group. Its root-created socket is
`/run/accel-radius-traffic/control.sock`, mode0660 for the application group.
Kernel SO_PEERCRED nevertheless requires the exact application UID on every
connection. The collector has no database access and no saved API password.
Its code runs directly from the installed release path and its service is
PartOf nexus-radius.service so updates restart it with the application.
Enable the new socket for both sockets.target and nexus-radius.service: PartOf
propagates the updater's stop, while this new dependency reopens it on app start.
The first authorized connection activates the collector. Do not activate the
collector before its installed release path exists.

Its private root-owned config `/etc/accel-radius-traffic/collector.json` is
mode0640 for its own group and contains only schema1, numeric host, default
port, tls_server_name and certificate_sha256. The root-provisioned PUBLIC NAS
certificate `/etc/accel-radius-traffic/nas-ca.pem` is mode0644. Certificate chain
and hostname validation stay enabled. The fixed TCP address and separately
root-trusted TLS name identify the existing NAS without changing its certificate;
an exact DER SHA256 pin is checked before sending Authorization. No redirects,
web-selected host/TLS identity, verification bypass or credential in a URL is
used. The existing encrypted NAS API username/password/port are authoritative:
the app sends them over local peer-authenticated POST `/credentials` with an
opaque revision. They remain in collector memory only; DELETE `/credentials`
clears them and all measurement baselines. A profile port change remains bound
to the fixed host and verified certificate. No profile secretly rotates the NAS
account; change that account explicitly in its native settings tab.

Local Unix RPC returns `{data:...}` for GET `/status` and `/snapshot`, POST
`/credentials`, DELETE `/credentials`, POST `/radius/enabled` or `/nas/enabled`
with `{enabled}`, and POST `/ping` or `/torch` with the fixed identity triple.
Status reports configured, host, port, radius_enabled, nas_enabled, nas_reachable,
status, interval_seconds1, has_credentials and optional api_username. Unreachable
NAS enabled state is null. Snapshot adds local receipt observed_at, epoch,
sequence and at most10000 items containing identity, ifindex, nullable upload_bps,
download_bps and interval_seconds. `live` means a fresh authenticated counter
frame; its first sample can correctly contain unknown rates. Duplicate NAS
frames never refresh the measurement age. Missing/reset/reused/expired identities
never become zero. Integers remain exact through the uint64 delta calculation.

Each NAS counter frame requires decimal-string `frame_age_ns`. At response time
the NAS computes it from the oldest sample start (`sample_ns - span_ns/2`)
using its monotonic clock, and rejects frames aged four seconds or more. The
collector deducts that age plus the full counter-request HTTPS round trip from
its local receipt freshness origin and `observed_at`. This conservative bound
includes outbound latency; receiving a cached or delayed frame cannot make the
measurement current again. Missing age, invalid/future source timing or an age
plus round trip of four seconds or more yields unavailable measurements.
Unavailable instances receive fresh bounded timing in every batch rather than
retaining an old timestamp. Local freshness also rejects a future `observed_at`
after a wall-clock rollback, or an observation aged four seconds after a jump.

Each visible-page snapshot renews a four-second collector demand lease; idle
status checks are infrequent and never renew NAS counter demand. New demand wakes
the idle loop immediately. One shared persistent HTTPS sampling connection serves
all browsers, with bounded bodies/timeouts and reconnect backoff. A finite
diagnostic uses its own verified connection so it cannot block the sampler. A second sample is
needed for a new counter baseline. One-second scheduling uses the actual NAS
monotonic interval, not an assumed duration or an accounting-minute average.

Diagnostics verify the actual current instance, session ID, exact username,
interface generation and assigned IP before and after a bounded existing probe.
Ping sends one ICMP request. Torch samples only that PPP client's IPv4 traffic
for at most one second/512 packets and returns at most100 header-derived flow
aggregates. Only typed addresses, ports, protocol, direction rates and packet
counts leave the helper; no raw pcap, payload, stderr or arbitrary error string
is returned or logged. Caller-selected physical interfaces or filters are never
forwarded. Measurements do not alter billing, accounting, quota or history.

Run synthetic checks before provisioning or activation:

```
python3 -B deploy/traffic/collector.test.py
go test -race nexus_live_api.go nexus_live_agent.go nexus_live_api_test.go
```

Go checks run in a private work directory using only the three add-on files and
the existing compatible compiler. They inject session/diagnostic callbacks and
do not read actual NAS credentials, query a CLI or run a packet capture. Keep
the protected deployment proofs and all original configuration backups on their
server. Installation, account/file provisioning and the main.go patch require
the separately reviewed exact deployment plan; this directory has no installer.
