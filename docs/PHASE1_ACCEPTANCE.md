# Phase 1 acceptance and release gates

## Reproduce local checks

Use Node 22 and run the commands below from `_src/`. Start with `npm ci`; review `npm audit` and scan the branch for secrets. Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:api`, `npm run build`, and `npm run test:e2e`. `npm run check` runs the main checks. The browser suite tests the production static export with the account service disabled by default.

The original Phase 1 local run passed 131 unit/session tests (including disposable PostgreSQL migrations), six API tests against PostgreSQL, 43 production-build browser tests, and the 20,000-row scale test. These are historical results, not acceptance for the account database update. The paid browser flow substitutes the Clerk SDK and account responses in Playwright and exercises real workspace, report, IndexedDB and backup code. It inspects outbound request URLs, headers and bodies and stored binary data for synthetic deal markers. Provider-hosted flows and the DevHub runtime still require staging verification. A build with synthetic server credential canaries contained none of the canaries in `out/`.

Use only a disposable local PostgreSQL 13+ cluster for integration tests:

1. Point `PHASE1_TEST_DATABASE_URL` at a loopback control database whose role can create test databases and run `npm test -- tests/unit/database.test.ts`.
2. Create a separate empty API test database and follow [database setup](DATABASE_SETUP.md) for role bootstrap and grants. Use `DATABASE_URL` for `db:check` and the distinct `DATABASE_MIGRATION_URL` for `db:status` and `db:migrate`. For loopback non-TLS only, use `DATABASE_SSL_MODE=disable`. Run `npm run db:migrate` twice and confirm status.
3. Set `API_TEST_DATABASE_URL` to that migrated test database and run `npm run test:api`. These tests use locally generated signing material and mocked Stripe API reads; they do not process money.

| Area | Expected result |
|---|---|
| Free | Load the site without credentials, run the sample walkthrough, confirm and export the known-good register. Reconciliation continues offline after load. Light/Dark/System and responsive layouts remain usable. |
| Account and billing | Reject missing, expired, wrong-origin and invalidly signed credentials. A signed-in Free user has no paid tools. Only applied provider state gives Professional access. Duplicate/out-of-order webhook events cannot create another subscription or overwrite current state with stale status. |
| Data and migrations | Schema contains only account/operational records. Migrate from an empty database, repeat and run concurrently safely. A failure is sanitized and does not commit a partial batch. |
| Vault and backup | Save encrypted records, lock, reopen, reject wrong passphrases and tampered data. Separate accounts cannot open each other’s vaults. Restore `.closedesk` in a fresh browser without overwriting existing deals. |
| Reports and privacy | Compare PDF/report values to the reconciliation engine and show unresolved exceptions. Capture all browser request URLs/headers/bodies, and inspect browser persistence using synthetic canary strings; deal data never leaves the browser. Confirm no secrets are present in client assets. |

## External staging gates (not established by local tests)

- Deploy to DevHub behind HTTPS with liveness/readiness configured. Verify migrations and least-privilege app access over the actual private route with certificate verification. Check browser and edge CSP headers and application rollback.
- Use a real Clerk test instance to validate hosted sign-up, email verification, sign-in, recovery, MFA, sign-out, session replacement and deletion. Confirm permitted origins and provider callbacks.
- Use Stripe test mode to validate Checkout, Customer Portal, renewal, cancel, expiry, failure and retry. Inspect signed webhook deliveries. Confirm access changes only after the backend updates it. Production charges remain off until explicitly approved and configured.
- Repeat canary capture on staging while signed in and performing saves, backups and PDFs. Include any provider requests, redirect paths and DevHub operational logs; there should be no canaries, filenames, uploaded logos, amounts, or reviewer notes outside the browser.
- Confirm what happens when each SaaS dependency or provider is unavailable, including ingress behavior and keeping an accessible Free path.

No evidence of a live DevHub deployment, live Clerk acceptance, live Stripe payment, or independent audit is implied by these instructions.

For the account database update, also complete [Phase 1 database acceptance](PHASE1_DATABASE_ACCEPTANCE.md) and the [Shadw deployment runbook](SHADW_DEPLOYMENT.md).
