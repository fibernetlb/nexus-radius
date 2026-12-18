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

For unsampled NetFlow v9 IPv4 templates with uptime timestamps, the worker
reads fields at offsets validated when the template arrived. Other templates
use the general decoder. Both paths retain the same counter limits.

The worker starts with normal lookups. When at least one in eight valid
records in a batch had no session match, it enables an extra check for
that NAS on the next batch. Fully mapped traffic switches it back off.
After replay and record validation, this check skips session lookups for
addresses absent from that NAS's session history. Both endpoints are checked.
An address match still needs a session covering the flow's time interval.
The original remote address always reaches the subnet and quota rules.

SQLite tracks address additions and moves with two triggers and one revision
per NAS. The worker checks the revision inside the same write transaction.
It uses the full lookup while refreshing frequently changing address sets,
in nested transactions and above 8,192 distinct historical addresses per NAS.
This limit affects only the optimization. No flows are sampled or capped.

For verification, run the following tests with synthetic data.

```sh
node --test tests/flow-worker.test.mjs tests/flow-aggregation.test.mjs tests/flow-early-filter.test.mjs tests/netflow-fast.test.mjs
```
