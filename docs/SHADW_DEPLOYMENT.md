# Shadw deployment runbook

This runbook distinguishes public probe results from settings and integrations that require operator verification. The [DevHub deployment API documentation](https://dev.autheo.com/docs/api-reference/deployments/create-a-deployment) points to the Shadw API; [Shadw’s getting-started guide](https://shadw.cloud/docs/getting-started) describes Git builds, Dockerfile containers, runtime environment scopes, and deployment promotion. Do not change the existing public deployment during a staging setup.

For a new no-build Free preview on Shadw, use the [DevHub static format lane](DEVHUB_DEPLOYMENT.md#free-devhub-static-format). The Node service and its existing domains are covered below.

The [public Close Desk application](https://autheo-close-desk.shadw.app/) returned HTTP 200 on `/api/health`, `/api/ready` and `/api/config` on December 4, 2026. Both Professional and billing were disabled. Those checks do not exercise PostgreSQL, Clerk, or the branch in this runbook. No change was made to the public deployment.

## Repair the existing Professional deployment

On December 5, 2026, `autheo-close-desk-pro.shadw.app` returned `200` from `/api/health`, `503 {"error":"not_ready"}` from `/api/ready`, and `professionalEnabled: true`, `billingEnabled: false` from `/api/config`. The Node-generated HTML already allowed the configured Clerk origin and blob workers, but the live HTTP CSP matched the former catch-all policy in `vercel.json` (`connect-src 'self'; worker-src 'none'`). Browsers enforce both policies, so the HTTP header still blocked Clerk. The readiness failure is separate: that probe checks whether PostgreSQL is reachable and the runtime role can query the required account schema. Fixing CSP alone won't restore account access after returning from Clerk if PostgreSQL remains unready.

### Shadw routing and build settings

Apply these settings only to **autheo-close-desk-pro**. Leave the Free project, domain and production branch unchanged.

| Setting | Required value |
|---|---|
| Domain destination | Professional Node service for **all paths** on `autheo-close-desk-pro.shadw.app`, including `/`, `/account/`, `/deals/`, `/guide/`, `/reconcile/`, `/tokenization/`, document aliases/redirects and errors, Next assets/navigation payloads, and `/api/*`. The root layout loads account state on every document. |
| Routing precedence | One catch-all proxy to Node, ahead of any static or framework route. No static `out/` route or SPA fallback on this hostname. Preserve paths, query strings, methods, request bodies, authorization and webhook signature headers. Do not apply Next.js trailing-slash redirects to `/api/*`. |
| Response headers | Pass Node's `Content-Security-Policy` through unchanged. The shared `vercel.json` no longer sets CSP; redeploy the updated source so Shadw can regenerate its route headers. Remove any saved copy of the old rule in the Professional project or gateway. Do not append a second CSP. Preserve Node's other security and cache headers. |
| Listener and probes | `0.0.0.0` and Shadw's injected `PORT`; if configurable and not injected, set the runtime and ingress port to `3000`. Use `/api/health` for liveness, `/api/ready` for dependency readiness, with no trailing slash. Avoid using dependency failure to restart the process or break the independent Free deployment. |
| Settings → Environment Variables | Select the correct environment (preview or production) and **Available during: Runtime**. Set `NODE_ENV=production`, `APP_URL=https://autheo-close-desk-pro.shadw.app` for production, `ENABLE_PROFESSIONAL=true`, `ENABLE_BILLING=false`. Keep `DATABASE_URL`, `CLERK_SECRET_KEY`, and `CLERK_WEBHOOK_SIGNING_SECRET` Sensitive and runtime-only; use `CLERK_PUBLISHABLE_KEY` from the same instance and keep DB TLS verification enabled. Use the actual preview origin for a preview's `APP_URL` and Clerk callbacks. |

If the existing deployment already routes all paths to Node as the public probes suggest, keep that build lane and routing. Redeploy updated source to the **Professional project**, then check the live header below. This change does not require the OCI builder or any Free project setting changes: the Free static export still enforces its original CSP from the HTML and blocks framing via `X-Frame-Options: DENY`. If the old CSP persists after redeploy, ask Shadw support to remove the saved override for this hostname and pass through Node's header. An application commit cannot supersede an independent gateway rule.

### Professional-only Dockerfile deployment

Use this lane only if a replacement Node runtime is needed and the OCI builder is available. The [Dockerfile](../deploy/shadw/Dockerfile) keeps `out/` inside the container; it does not publish a separate static artifact or include `vercel.json`. The existing **`cursor/shadw-professional-deploy-b4e1`** branch has a root Dockerfile and no `vercel.json`. **Do not merge that deployment branch into `main`**: a root Dockerfile changes auto-detection for Free as well. Keep Free pointed at `main`.

In the Professional project's **Settings → Build**, use the repository root, automatic Dockerfile detection, and clear framework/static overrides (especially an output directory of `out`). The image owns install/build/start; the `.dockerignore` excludes environment files and the image has no build arguments for credentials. Set the preview-scope runtime variables, then select the Professional branch in DevHub or use this body with the [Git deployment API](https://dev.autheo.com/docs/api-reference/deployments/create-a-deployment):

```json
{
  "repo_url": "https://github.com/Lpierzina/Autheo-Close-Desk",
  "project": "autheo-close-desk-pro",
  "branch": "cursor/shadw-professional-deploy-b4e1",
  "root_dir": ".",
  "target": "preview"
}
```

Confirm the deploy log cloned the Professional branch, selected a container, and that HTTPS serves the Node policy. After validation, change only the Professional project's production branch to `cursor/shadw-professional-deploy-b4e1` and deploy with production runtime values. Verify the public hostname again after cutover. A root Dockerfile selects the build lane from Git; it cannot change an independent gateway override or configure private networking.

#### If `BUILDER_V2_UNAVAILABLE` appears

[DevHub deployment `dpl-a416eb4e3c`](https://dev.autheo.com/deploy/dpl-a416eb4e3c) failed on `autheo-devhub-1` with `OCI source builds require the runsc BuildExecutor`, after cloning `main` and before any Dockerfile step. This is separate from the earlier Hybrid runtime-probe timeout and from PostgreSQL readiness. The runtime-only environment notice is informational. Do not retry the same build or put secrets in build scope to work around this error.

- Ask DevHub support to enable the `runsc` BuildExecutor on `autheo-devhub-1` or route the Professional build to an eligible worker, while retaining runtime placement with access to the private PostgreSQL endpoint. Include the deployment ID and exact error. Using the correct branch won't supply a missing builder.
- [Shadw advertises deployment from a container image](https://shadw.cloud/). If the Professional project exposes that source type and DevHub confirms it skips the Git OCI source builder, build the existing Dockerfile in an approved builder, publish to your authorized registry, and deploy the immutable image digest as a preview. Use the same runtime-only variables and private network. The public Git deploy API above is for Git, not an image reference; don't substitute an image for `repo_url`. If the option is not exposed, ask DevHub for the supported image-import workflow rather than guessing an API or changing runtime isolation.
- If Free's project saved an OCI or Docker override, clear it in **Settings → Build** after the Free source is restored; continue deploying `main` with its existing Free settings. Do not promote a Professional preview until the runtime checks and real Clerk sign-in pass.

### Run the database check from the app runtime

1. In Shadw, verify the Professional workload can reach the existing **close desk test** PostgreSQL resource on its native private route. The public probes showed the Professional workload served in San Jose; that label alone does not establish that the cell can reach the database host. Have Shadw confirm the app placement/private route, PostgreSQL DNS hostname, port and trust chain. Use the native URL for `close_desk_runtime` in **Settings → Environment Variables → `DATABASE_URL` → Sensitive → Runtime** (`sslmode=verify-full`), and set `DATABASE_SSL_CA` at runtime if the endpoint needs its private CA. Do not use a SQL-over-HTTP URL, a database service's loopback address, or a migrator/owner credential.
2. If Shadw provides an authorized shell **inside the running Professional instance**, run `cd /app && npm run db:check` for the supplied container (use the actual app working directory if keeping the existing service, and make sure its artifact contains `scripts/db.mjs`). Do not copy the URL out of the platform or use a build console, generic sandbox, or local terminal as evidence of connectivity. Shadw's public docs do not document a hosted exec command. For the supplied Dockerfile deployment without a shell, set `CLOSE_DESK_DB_CHECK_ON_START=true` at **runtime only** for the diagnostic rollout, then redeploy. Open that deployment's **runtime logs**: expect `PostgreSQL connection OK (read-only check).` or a sanitized `db:check: ...` failure before the listening log. It runs once per container start, writes nothing to PostgreSQL, and a failure does not mask readiness or prevent liveness. Remove the flag and redeploy after diagnosis. If you cannot use the container lane, ask Shadw to run the same command in the live workload; do not move database access to the build stage.
3. If `db:check` fails, correct the specific connection issue (native DNS/TCP route, approved CA/hostname, database name or runtime login), then repeat it. If it succeeds, use the same release's full checkout in an authorized private operator shell/job targeting the same database. Run `npm run db:status` with only the migrator URL; expect `applied 0001_phase1_accounts.sql` and `applied 0002_customer_accounts.sql` with valid checksums. If pending or under-granted, use the [database setup procedure](DATABASE_SETUP.md#roles-bootstrap-and-migration) to apply reviewed migrations and grants. Then inject all three role URLs into the operator job and run `npm run db:verify`. It checks the migration ledger and effective role grants read-only, including that the web role cannot read/write the ledger or do DDL. Keep the migration and diagnostics URLs out of the app service. Check public readiness again; a successful `SELECT 1` alone is not readiness.

### Acceptance on the Professional hostname

- Check `GET` and `HEAD /api/health` and `/api/ready`: both must return `200`, no redirect, `Cache-Control: no-store`; HEAD has no body. Check `/api/config` reports `professionalEnabled: true` and `billingEnabled: false`.
- Inspect raw headers (`curl -sS -D - -o /dev/null https://autheo-close-desk-pro.shadw.app/account/`, then repeat on the other documents above). Expect exactly one HTTP CSP with page-specific script hashes, `connect-src 'self' https://uncommon-boxer-4850.clerk.accounts.dev` for the currently observed instance (use `/api/config`'s `clerkFrontendOrigin` if changed), `worker-src blob:`, `frame-src 'none'`, and `frame-ancestors 'none'`. The HTML has one matching meta policy without the header-only `frame-ancestors`. In a clean browser, load `/account/` and `/deals/` directly and navigate between them; look for enforced CSP errors after hydration and during sign-in, not just at initial load.
- With a disposable **real Clerk test user**, complete the hosted sign-in and return to `/account/`. Confirm authenticated `/api/me` is `200` and that the stable account ID and expected identity metadata are backed by the matching `public.users` row in the approved operator connection. Verify sign-out/in and inspect Clerk lifecycle deliveries. Do not retain tokens, account PII, or webhook payloads in the acceptance evidence.
- Reconcile a synthetic deal and confirm investor/financial markers stay out of request URLs, headers and bodies. Check the independent Free host still operates with Professional and billing off. Do not enable Stripe or add a billing smoke transaction for this repair.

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
