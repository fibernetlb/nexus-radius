# Reference interface

Nexus RADIUS offers two dashboard styles: **Clearline style** and **Reference
style**. The header chooser saves the signed-in operator's preference. The
Reference header also offers its own light/dark choice. Both styles use the same
Nexus users, services, invoices, payments, usage and settings. Save current edits
before switching styles.

Reference navigation uses routes such as `#ref/overview`, `#ref/users`,
`#ref/services`, `#ref/resellers/list` and `#ref/settings/preferences`. The menu
groups Subscribers, Sales & Money, Network, Engage, Insights and System. Use
**Jump to…** or Ctrl/Cmd K to find a page. On smaller windows, the navigation
button opens a drawer; Escape closes it. Existing Clearline routes remain
available through its style.

## Access

Administrators manage the full native system. Resellers operate within their
assigned subscriber and financial scope. Activated restricted accounts have one
reseller scope and supported view permissions; they can change their own
appearance, password and two-factor settings while business changes are denied.
Permission names shown in a group do not imply every external/source permission
has a running native implementation.

The account menu opens profile/password controls and sign-out. Two Factor
Authentication supports an authenticator app and one-use recovery codes. Save
recovery codes when first displayed. Enabling, disabling or replacing recovery
codes invalidates existing sessions and requires a new sign-in.

## Users and prepaid billing

Create a user with a PPP login, service and ownership/contact details. In Reference
style, adding or renewing a user assigned to a reseller debits that reseller's
prepaid wallet. Review the quoted price, currency, period and remaining balance
before confirming. Insufficient funds or an outdated quote cancel the complete
operation. Wallet debit, payment, service validity and the action receipt commit
together. Direct accounts retain unpaid invoices and manual payments. Clearline's
existing manual billing workflow remains available.

Paying the exact invoice amount activates or extends the configured full service period.
The configured service can use days or calendar months. Issued invoices retain
their price/currency/period snapshot; changing a future service price does not
rewrite paid history.

The user editor groups Overview, Info, Location, Documents, Quota, Live graph,
Invoices, Wallet, Counters, Refills and Logs. Each panel describes unavailable
history or unsupported behavior. Online state comes from recent accounting
sessions. Expiry/access status and quota/FUP state are separate facts.

Bulk create/update uses native CSV fields with preview before apply and a bounded
batch size. Quoted commas/quotes/newlines are supported by the parser. Column
counts and field names must be valid. A preview is not a committed change.
Bulk creation shows all reseller charges and confirms one atomic batch; a failed
row rolls back all users, invoices, payments and debits in that batch.
Financial operations use request IDs so an unchanged retry can recover its
recorded result. Follow an uncertain-outcome prompt before starting a replacement
payment or transfer.

Reseller/user/customer wallets record local manual credits and withdrawals in
separate currency accounts. A wallet invoice payment debits the exact invoice
amount once. Reseller top-ups and withdrawals are local requests; posting depends
on administrator approval and recorded payment. These records do not transmit
money to a bank or external wallet.

Refunds record either money already returned outside the system or a credit to
the original paying wallet, in the original invoice currency. The receipt preserves
service validity and quota grants. It cannot exceed the unreturned payment.
Cancel Refill applies to unpaid refill invoices only. Speed restrictions use a
compatible existing service's rate profile and can be reversed independently of billing.

Global system currency is active billing configuration. Currency changes retain
numeric prices and existing invoice/payment/wallet history; they perform no
exchange-rate conversion. Additional card/portal/exchange/rounding fields are
saved configuration until a screen reports an active integration.

## Services, FUP and NAS

The Services menu uses the native service editor and table workspace. Info holds
service price/period and supported base shaping. Quota contains Daily, Monthly,
Free time, Refills and Daily counter. Global quota unit and daily-reset timezone
come from billing settings. Manual daily/monthly resets preserve measured usage
and apply explicit credits/baselines.

Supported policies depend on the NAS rate profile. The editor validates shaping,
traffic groups, queues and supported attributes against native constraints.
Static IP rentals have their own inventory, tariffs and invoices. Traffic
counters/queues report accepted flow measurements; classification changes affect
future accepted traffic.

Register/edit a NAS in Nases to maintain the RADIUS server's client configuration.
The local apply status indicates pending, applied or failed/retry state. NAS
registration does not configure the remote concentrator's RADIUS destination,
shared secret, address pools or operating system. Session policy delivery is
confirmed through accounting/CoA state rather than an assumed success message.

## Documents and backups

Document content support, when enabled by this release's capability response,
stores encrypted JPEG/PNG/passive PDF content with scoped access, revisions and
verified downloads. Current limits are1MiB per file,8MiB retained per user,
32 active document records per user and a default64MiB retained raw-content
budget for the server. The screen's returned limits reflect the actual
configuration. Archiving retains encrypted bytes; restoration recovers the same
content. Replacement retains only the latest content. Active PDFs, HTML, SVG and
executable uploads are rejected. File validation is not an antivirus service.

Database Backups creates consistent native SQLite snapshots, verifies downloads
and supports soft archive/unarchive and scheduling. Preserve the original server
encryption key separately: database snapshots exclude it, and encrypted
credentials/content require it for recovery. The API advertises the installed
snapshot/download/upload limits. Encrypted documents add physical database
overhead beyond their raw-byte budget.

Import validates a standalone native SQLite file for preview. It reports generic
integrity/schema diagnostics and does not replace the live database. Live restore
and external backup destinations require their own supported implementation.
The available Backups tabs describe those capability boundaries.

## Tickets, reports and integration boundaries

Tickets and Helpdesk keep local conversations, statuses, assignments and audit
history. Manual in-app notifications use local delivery records. External email,
SMS, WhatsApp and push require real delivery adapters. File-attachment settings
apply only when an attachment handler is implemented and advertised.

Reports show retained native records or current snapshots. Historical expiry
dates, peak traffic, hourly measurements, daily online snapshots and
authentication outcomes cannot be reconstructed when they were never retained.
A Live graph or report tab may explain that its required telemetry is absent.
Downloads should be interpreted with the displayed date/scope/measurement basis.

Live graph rates use actual accounting intervals, with unknown initial/reset
rates left blank. They are not per-second measurements. Up to120 samples per
user are retained. Hourly accepted flow measurements retain up to31 days.
Online Users Log can record one daily snapshot at the configured local time;
retention is capped at366 days. RADIUS reply logs record the local terminal
post-authentication result, up to1,000 replies per user for30 days. No earlier
history is reconstructed, and a reply does not prove a completed PPP session.

IPTV, CPE, firmware, payment and AI screens expose local configuration/catalogues
and capability notices. Provider activation, remote device commands, payment
verification and AI execution require configured, supported adapters. Saved
credentials or an enabled draft switch alone do not activate them. Addon records
change access only when a native addon policy integration is explicitly present.

Network settings currently expose observed interfaces/DNS. Live network changes
and certificate issuance require their own supported implementation.
Services offers an administrator RADIUS restart, reboot and shutdown through the
installed local maintenance worker. Each action requires confirmation. An uncertain
power outcome is never automatically retried; an accepted request does not prove
the machine completed shutdown. Domain/branding records require an active routing/certificate
integration before they affect live hosting. Settings marked saved-only remain
draft configuration.

Reference-style menu and tab compatibility describes the interface structure.
Nexus continues to apply its documented native prepaid, RADIUS and measurement
semantics. The capability notices on each page identify active local behavior,
saved drafts, missing telemetry and required external integrations. This document
does not assert a deployment, provider connection or imported operational data.
