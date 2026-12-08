# Phase 1 database acceptance

This checklist supplements the [Phase 1 release gates](PHASE1_ACCEPTANCE.md). Run local commands from `_src/`. Tests use disposable PostgreSQL and synthetic Clerk/Stripe events. They do not prove a live Shadw deployment, webhook delivery, or payment.

## Local release checks

1. Use Node 22 and a disposable loopback PostgreSQL cluster. Set `PHASE1_TEST_DATABASE_URL` to a control database whose role can create throwaway databases, then run `npm test -- tests/unit/database.test.ts`. Run with PostgreSQL configured so the test does not silently skip live cases.
2. With the [bootstrap and grants scripts](DATABASE_SETUP.md#roles-bootstrap-and-migration), verify a fresh database and an upgrade from `0001` with existing Free, paid, and deleted fixtures. Confirm `0001` still verifies byte-for-byte, `0002` preserves account, preference and billing history, unknown values are not invented, and existing deletion tombstones survive. Run migrate twice and check status; exercise concurrent runs and transactional failure in disposable databases only.
3. Give `db:migrate` and `db:status` only `DATABASE_MIGRATION_URL` and `db:check` only `DATABASE_URL`. Explicitly verify that the migration commands fail without the migration URL even when the runtime URL is valid. For `npm run test:api`, use the runtime login in `API_TEST_DATABASE_URL` and an owner login **for the disposable test database only** in `API_TEST_ADMIN_DATABASE_URL` for fixture inspection and cleanup. The test deliberately interrupts its own loopback PostgreSQL proxy.
4. With synthetic signed webhooks, test verified and unverified primary email, webhook-before-first-auth and first-auth-before-webhook, duplicate IDs, out-of-order provider revisions, invalid signatures, and deletion before creation. On deletion verify redaction, preference/entitlement removal, durable tombstones, denied old sessions, and retriable Stripe cleanup if applicable. Confirm valid sessions preserve `first_app_auth_at` and advance `last_app_auth_at` according to the app observation policy; those are not Clerk sign-in events.
5. Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run test:deployment`, and `npm run test:e2e`. Check the Free path with no provider credentials and the existing signed-session, origin, and Stripe entitlement flows. Confirm workspace canaries stay out of HTTP requests, logs, database records, and built assets.

## Database role and optional MCP checks

Run `npm run db:verify` with all three role URLs pointed at the same database. Then run behavioral checks against the scratch database with separate connections for each login. A read-only transaction error is not proof of correct grants: explicitly verify denied privileges and, in scratch, verify the denial persists if the diagnostic session sets its default transaction mode to read/write.

| Login | Must work | Must be denied |
|---|---|---|
| Migrator | Migration status and DDL; owns Close Desk objects and writes its ledger | Superuser and role-administration privileges |
| Runtime | `db:check`, account/preferences, verified webhook, billing and entitlement operations | Creating/dropping objects, modifying the migration ledger, assuming the migrator or diagnostic login |
| Diagnostics | `SELECT` on `account_summary`, `registrations_daily`, and `subscription_summary` in `close_desk_diagnostics` | Raw `public.users` (including Clerk IDs), preferences, subscriptions, entitlements, webhooks, audit and migration ledger; app tables writes, DDL, or assuming a stronger login |

Seed synthetic rows, cross-check the actual aggregate counts, and ensure the result shows no raw identifiers, profile text, provider reference, or workspace fields. With the [optional pinned MCP setup](POSTGRES_MCP_SETUP.md), use `execute_sql` for each of the three allowed SELECTs and confirm a raw table SELECT and write are refused. Check logs contain no DSN or event body. Restricted mode is defense in depth; the direct SQL checks prove what PostgreSQL itself enforces.

## Staging sign-off

Follow the [Shadw deployment runbook](SHADW_DEPLOYMENT.md). Record the commit SHA, release environment, migration status, role probe outcomes, liveness/readiness status, synthetic provider delivery outcomes, data-boundary checks, and rollback compatibility without credentials or personal data. Confirm private DNS/routing and certificate verification from the actual deployment and migration job. Replay the Clerk lifecycle with a real test instance and validate billing with Stripe test mode before promotion. Leave any unverified item open.

## Evidence from this branch

On disposable PostgreSQL 16, both migrations applied, rerunning them reported no pending migrations, and `db:verify` passed with separate logins. The API integration test queried the stored synthetic customer directly: **one row**, the same UUID after a returning session, a matching primary email and verified status, Clerk creation/profile sync timestamps present, and an advancing application authentication timestamp. Test fixtures use synthetic signed credentials and stub provider responses; they do not prove live Clerk registration or live Stripe billing. The tests also exercise migration from existing Phase 1 rows, least-privilege denial, pool limits, recovery, webhook deduplication, deletion redaction and stale-event rejection. Local stdio MCP opened the three aggregate views and could not read the raw account table or write.

The public Shadw probes returned HTTP 200 on December 4, 2026 with both account and billing flags off. No database or Clerk credentials or Shadw runtime access were available here. The selected native endpoint, Shadw TLS and database role grants, live migrations, real Clerk registration and webhook delivery, and Cursor-to-Shadw MCP connectivity are all unverified. No new Shadw database was created and no live settings were changed.
