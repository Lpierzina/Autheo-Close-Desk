# Phase 1 architecture

The pilot was a static Next.js App Router export with a React in-memory session. The CSV parser/normalizer, exact-decimal reconciliation engine, exception decisions, confirmation and formula-safe CSV exports are in `src/domain` and `src/session`. The synthetic fixture workflow and design assets are unchanged. Static files can still be hosted independently for Free use.

| Boundary | Responsibilities | Storage |
|---|---|---|
| Workspace, reports and readiness | Local imports, validation, reconciliation, allocation review, export and readiness | Browser memory; explicit downloads |
| Professional vault | Local dashboard, encrypted save/restore, portable backups | Account-separated encrypted IndexedDB and `.closedesk` downloads |
| Account client | Clerk session, read verified entitlements, request Stripe redirects | Clerk session mechanisms; no financial state |
| Node service | Serve the static export; account, entitlement, billing, signed webhooks and health routes | PostgreSQL account/billing rows, never deals |
| Clerk / Stripe | Authoritative identity and billing respectively | Provider-side identity/payment records |

Use the DevHub Node service for Professional. It serves the static artifacts and the API on the same origin; no Next dynamic routes or database client are in the browser bundle. Only public account configuration is returned by `/api/config`. The Node API accepts empty POSTs for Checkout and Portal, an exact theme enum for optional account preferences, and bounded JSON for signed provider webhooks. It uses Clerk’s stable subject (not email) and constrains signed sessions to this app origin. Checkout uses server-selected price and customer, never client-supplied identity or plan. Stripe Checkout and Portal are separate pages. Redirecting back does not update access.

`pg` is pooled and small; no ORM or external database is required. Versioned SQL provides a portable migration with a visible schema, history checksums and a PostgreSQL advisory lock. In a webhook transaction an event is deduplicated and billing/entitlement changes are committed together. Stripe is re-read rather than treating an old event payload as current. Access requires an active verified entitlement and an unexpired paid period. Provider events and exceptions are logged without raw payloads.

Business, Enterprise and custom tokenization are informational only. There is no Autheo L1 activity, token issuance, collaboration or server backup. The readiness result is deterministic decision support for further assessment, not legal or financial verification.
