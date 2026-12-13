# Nexus RADIUS

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Dependency-free Node.js 24, SQLite, a vanilla browser interface, FreeRADIUS 3.2 and native systemd services. Linux hosts can use an online installer or purpose-built offline installation media.

## Users

Network administrators manage subscriber access, fair usage, resellers and prepaid collections. Resellers manage only their assigned subscriber accounts and billing.

## Product Purpose

Provide RADIUS and prepaid billing for accel-ppp with daily FUP and NetFlow usage classification. Operators can exempt selected remote subnets from quota consumption.

## Operating Context

RADIUS accounting identifies subscriber sessions. Unsampled NetFlow/IPFIX supplies chargeable and bypass traffic measurements. A paid invoice activates or renews service. Acknowledged CoA/Disconnect reconciles policy changes and service expiry.

## Capabilities and Constraints

- Operators supply actual NAS/exporter addresses, subscriber accounts, prices and traffic policies.
- Daily quota/FUP uses the global daily reset timezone; explicit schedules and billing calendars retain their own calendar semantics.
- Quota exemptions affect future flow ingestion and preserve connection-speed limits.
- NAS settings support administrator edits with revision checks. Saving automatically validates and applies local FreeRADIUS clients; failed application keeps saved settings and offers status checks and retry.
- Reseller roles scope visible and editable records.
- Global currency changes preserve historical invoice/payment snapshots and do not convert numeric amounts.
- A single application process owns SQLite; capacity requires workload-specific validation.
- Fresh operational state and synthetic demonstration/test data remain separate.

## Product Principles

- Attribute usage to an identified session before consuming allowance.
- Keep payment recording and service extensions atomic and auditable.
- Distinguish access state, allowance state and expiry clearly.
- Display backend operational values and explicit loading/error states.

## Brand Commitments

Nexus RADIUS identifies the application. Functional interface consistency takes precedence over decorative claims.
