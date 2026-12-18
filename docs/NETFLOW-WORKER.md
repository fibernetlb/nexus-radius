# NetFlow collection

Nexus starts one NetFlow worker before reporting the application ready.
It uses the existing UDP listener address and port. No exporter or service
configuration change is required. Its own SQLite connection uses WAL,
full synchronous commits and the same policy and session checks as the
application. The worker does not handle login requests or issue CoA.

Within a short batch, each datagram keeps its replay key and each flow
keeps its own timestamps, direction, rule matches and rounding. The worker
combines writes to the same usage bucket and commits them with the replay
keys. After commit, the main service checks affected subscribers against
current policy. Normal shutdown drains accepted work. UDP delivery is
still best effort. Monitor the collector and socket drops during peak hours.
An exporter that uses templates must refresh them after a restart.

The live server needs its existing file-backed Nexus database. Every
worker checks the registered exporter before decoding a packet and reads
the current NAS, session intervals, plans and quota rules inside its
transaction. It keeps the subnet index only while all its inputs match.
Restarting the collector does not reset quotas or remove replay keys.

For supported unsampled NetFlow v9 IPv4 templates with uptime timestamps,
the worker keeps addresses as unsigned integers and times as UTC milliseconds.
It converts addresses to text only for records that need further processing.
Other templates use the general decoder. Both paths retain the same counter
limits, timestamp validation, sampling checks and replay keys.

The worker starts with normal lookups. When at least one in eight valid
records in a batch had no session match, it enables an extra check for
that NAS on the next batch. Fully mapped traffic switches it back off.
After replay and record validation, the worker checks both endpoints against
the NAS's recent session addresses. An address match still needs a session
covering the flow's time interval. The original remote address always
reaches the subnet and quota rules.

The window begins at the UTC hour containing the time eight minutes before
receipt. It includes open sessions last seen since then and sessions stopped
since then, including recovered sessions. To cover the 180-second grace
period, the filter only applies to flows ending at least three minutes into
that window. Earlier records use the full historical lookup.

SQLite tracks address assignments, NAS moves and advances into a later UTC
hour with three triggers and one revision per NAS. The worker checks this
revision inside the same transaction as the session lookup. For more than
32,768 addressed sessions it checks the all-history address set instead,
using the existing session index. During rapid changes, inside nested
transactions or above 8,192 distinct candidate addresses, it can always use
the full session lookup. These limits only affect the optimization.

For verification, run the following tests with synthetic data.

```sh
node --test tests/flow-worker.test.mjs tests/flow-aggregation.test.mjs tests/flow-early-filter.test.mjs tests/netflow-fast.test.mjs tests/nas-retirement-migration.test.mjs
```
