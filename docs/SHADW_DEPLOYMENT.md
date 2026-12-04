# Shadw deployment runbook

This is an operator checklist, not evidence that Close Desk is deployed or PostgreSQL is provisioned. The [DevHub deployment API documentation](https://dev.autheo.com/docs/api-reference/deployments/create-a-deployment) points to the Shadw API; [Shadw’s getting-started guide](https://shadw.cloud/docs/getting-started) describes Git builds, Dockerfile containers, runtime environment scopes, and deployment promotion. The project, active host/domain, network, database service, and permissions for Close Desk must be confirmed by an operator. Do not change the existing public deployment during a staging setup.

The [public Close Desk application](https://autheo-close-desk.shadw.app/) returned HTTP 200 on `/api/health`, `/api/ready` and `/api/config` on December 4, 2026. Both Professional and billing were disabled. Those checks do not exercise PostgreSQL, Clerk, or the branch in this runbook. No change was made to the public deployment.

## 1. Confirm prerequisites

- [ ] Identify the staging project and commit SHA, intended HTTPS origin, production branch, current public release, and prior compatible deployment for rollback. Use a stable staging origin for Clerk and webhook testing; confirm preview protection does not challenge requests to provider webhook paths.
- [ ] Confirm the target supports the [long-running Node service contract](DEVHUB_DEPLOYMENT.md#free-only-smoke-deploy-and-runtime-packaging), including the working directory, `PORT`, probes, same-origin API routing, and signal delivery. The build is a static Next export; successful framework detection or a healthy static page does not mean the separate Node API is running. If the project supports only framework/static builds, confirm a custom Node/container option. Shadw supports a Dockerfile path, but the platform-specific runtime/container configuration is not verified by this runbook.
- [ ] Confirm a dedicated PostgreSQL 13+ database, backups/PITR, an administrator or owner able to run bootstrap/grants, and a migration job or shell and app that can reach the same database over private DNS with verified TLS. Confirm direct DDL endpoint, CA/hostname, egress, and how to securely inject the migration-only credential. Do not open a public database port.

## 2. Establish staging runtime and database

- [ ] Build/test the chosen commit with Node 22 (`npm ci`, `npm run build`, `npm run test:deployment`). Deploy it as a Node service with `npm start` or the direct `node scripts/serve.mjs` launcher when the supervisor requires it. Confirm the runtime artifact includes `out/`, production dependencies and Node sources. Confirm routing with credentials and both paid feature flags absent/off.
- [ ] Follow [database setup](DATABASE_SETUP.md) in order: bootstrap, verify previous object ownership if upgrading, check status, migrate, confirm status, apply grants, and validate both permitted operations and denials. Verify from the actual private app and job routes. Do not run migration from the app startup or expose `DATABASE_MIGRATION_URL` to the web service.
- [ ] Set runtime-only `NODE_ENV=production` and the canonical `APP_URL`. Store `DATABASE_URL`, Clerk secrets, and Stripe secrets as sensitive values scoped to staging. Use the exact same origins and environment-specific provider keys for redirects, session verification, and webhook delivery. See [Clerk setup](CLERK_SETUP.md) and [Stripe setup](STRIPE_SETUP.md). Do not put database or provider secrets in build-time or public client variables. Leave billing off until Stripe test configuration and webhook coverage are ready.

| Scope | Variables and values |
|---|---|
| Initial runtime, non-secret | `NODE_ENV=production`, `APP_URL` exactly the deployed HTTPS origin (`https://autheo-close-desk.shadw.app` for that deployment), `ENABLE_PROFESSIONAL=true` only after migration/grants and Clerk are ready, `ENABLE_BILLING=false`. Keep the existing platform `PORT` and `HOST` contract. |
| Initial runtime, secrets | `DATABASE_URL` (native private runtime role), `CLERK_SECRET_KEY`, `CLERK_WEBHOOK_SIGNING_SECRET` (for the environment’s three lifecycle events). |
| Initial runtime, public key | `CLERK_PUBLISHABLE_KEY` from the same Clerk instance. Only this Clerk key is sent to the browser. |
| Optional runtime | `DATABASE_SSL_CA` for trusted private CA, `DATABASE_SSL_MODE` (default verified TLS), `DATABASE_POOL_MAX`, `DATABASE_CONNECT_TIMEOUT_MS`, `CLERK_ISSUER`, `CLERK_JWT_KEY`. |
| Migration job only; secret | `DATABASE_MIGRATION_URL` with the migrator login and a native direct PostgreSQL endpoint. Neither this nor owner credentials belong in the app. |
| Operator/MCP only; secrets | `DATABASE_DIAGNOSTICS_URL` for CLI verification and `CLOSE_DESK_DIAGNOSTICS_URL` for local Cursor stdio. Both use the diagnostics login, not the app/migration login. |
| Later, Stripe | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (server secrets), `STRIPE_PROFESSIONAL_PRICE_ID` (server config, recurring USD 99/month), `STRIPE_LIVE_MODE=false` for test, `ENABLE_BILLING=true` only in the approved billing environment once tested. |
| Local only | HTTP loopback with `NODE_ENV=development`; `DATABASE_SSL_MODE=disable` only for isolated non-TLS development PostgreSQL. |

## 3. Verify and promote

- [ ] Test `GET` and `HEAD` at `/api/health` and `/api/ready` on the intended HTTPS origin. Healthy responses are `200`; HEAD has no body. Confirm the exact paths, no redirects/static fallback, security headers, sanitized failures, and how ingress handles a `503` readiness response. Preserve a separate Free path if ingress would remove the only instance.
- [ ] Complete [database acceptance](PHASE1_DATABASE_ACCEPTANCE.md) and [Phase 1 release gates](PHASE1_ACCEPTANCE.md) using disposable identities and synthetic deal data. Check verified lifecycle events and redaction, entitlement changes only after processed Stripe test events, and no workspace data or credentials in provider traffic, logs, or diagnostics.
- [ ] Restart the app with initial account flags. Confirm `professionalEnabled: true`, `billingEnabled: false`, and healthy readiness through public ingress. Register a clearly labeled Clerk test identity, verify email, sign out/in and compare the same database UUID, change the primary email, save optional preferences, check Free access, and delete the test identity. Observe webhook delivery in Clerk and verify the tombstone and redaction through the approved operator connection. Do not copy the subject, email, billing IDs, or provider payloads into the evidence report.
- [ ] Record the deployment ID, commit SHA, migration state, probe results, and rollback compatibility without credentials or personal data. Before switching traffic, verify distinct production credentials, a production-ready database and provider endpoints, the approved custom domain and TLS, and explicit billing approval for live Stripe. Do not infer the current production URL from an example or preview address.

## Rollback and incidents

Promote or redeploy the last compatible application artifact if needed. Leave applied migrations and the ledger intact; use the [database recovery procedure](DATABASE_SETUP.md#updating-and-rolling-back) if schema/data must change. Avoid rolling back to a build that silently acknowledges `user.created` or `user.updated` without syncing them unless there is a plan to pause and replay/reconcile those deliveries. Preserve signed deletion handling and Stripe cleanup in any environment with active customers; disabling billing is not a cancellation strategy. During a failure, keep Free available where possible and record which private routes, feature flags, probes and provider deliveries failed without copying raw bodies or secrets.
