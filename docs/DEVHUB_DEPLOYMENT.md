# Deploy to Autheo DevHub

The existing public deployment is not changed by this branch. Start with a new DevHub staging app and test-mode integrations. This repository does not establish that DevHub has provisioned any service or that the app is deployed there.

1. In [Autheo DevHub](https://dev.autheo.com/), create/select the staging project. If enabling Professional, provision PostgreSQL and choose its private connection as described in [Database setup](DATABASE_SETUP.md). Verify the app and migration job are placed on a network that can resolve and reach it; a database container’s loopback address is not the app container’s loopback address.
2. Deploy the feature branch from Git. If your DevHub project supports ZIP deployment, package the tracked repository at its root (e.g. `git archive --format=zip --output=close-desk.zip HEAD`); do not include `.env`, `node_modules`, or private data. Select Node 22 and set the service root to the repository root.
3. Use `npm ci` for install, `npm run build` for build, and `npm start` for start. Select a **Node web service**, not a static output deployment for Professional. Configure the ingress’s target to match `PORT` (default `3000`); the service binds `0.0.0.0` by default. Terminate TLS at DevHub’s ingress and enforce HTTPS there. Keep request bodies/authorization headers out of ingress logs.
4. Configure server-side environment values from [`.env.example`](../.env.example). Set `NODE_ENV=production` and set `APP_URL` to the canonical HTTPS origin for this environment. Leave both feature flags off for a Free-only smoke deploy. When enabling Professional, add private database credentials, Clerk config and deletion webhook secret; add the Stripe test configuration before turning on billing. Do not copy production keys to staging. There is no need to rebuild for an environment change; restart the Node service.
5. When setting up Professional, install dependencies from a one-off job or shell **in the intended private network** and run `npm run db:check`, `npm run db:status`, then `npm run db:migrate` and `npm run db:status`. Keep the migrator credential in that job only. See [Database setup](DATABASE_SETUP.md) for role grants and rollback. Do not add migrations to the start command.
6. Configure `GET /api/health` (expect `200`) for liveness and `GET /api/ready` (expect `200`) for readiness. Use the exact paths without trailing slashes. Both also accept `HEAD` with the same status and no body. An unready database returns a sanitized `503` on readiness; it does not prevent the already-running process from serving Free pages. Check ingress behavior: if readiness removes the only instance from routing, the ingress can still make Free unavailable. Where continuous Free access is required, retain the separate static Free deployment or use liveness for public ingress and monitor readiness independently.
7. Follow [Clerk setup](CLERK_SETUP.md), [Stripe setup](STRIPE_SETUP.md), and the [acceptance smoke checklist](PHASE1_ACCEPTANCE.md). Check browser requests with synthetic records; include staging requests to both providers and webhook deliveries. Confirm disabled or unavailable paid dependencies deny paid operations.

To promote, provision separate live services and an approved Autheo domain, confirm database access and migrations, set up live Clerk, validate Stripe test-mode acceptance results and obtain billing approval before setting `STRIPE_LIVE_MODE=true` with live credentials and price. Smoke test under the approved domain before switching traffic. Keep the existing public URL in service until the new domain and rollout are approved. For application rollback, redeploy the previous compatible build and disable billing if needed; database rollback is separate. If DevHub lacks a one-off job, private network routing, TLS CA/hostname details, or secure webhook ingress, obtain those from DevHub engineering before enabling Professional.

Turn off payment traffic deliberately: disabling billing disables Stripe processing in this service, including deletion cleanup for customers with billing references. If an environment with paying customers must stop new sales while continuing billing operations, first coordinate Checkout availability and webhook/deletion coverage with the operator; do not leave customers with active subscriptions and no cancellation path.

## Free-only smoke deploy and runtime packaging

The Next.js build only emits static pages. `npm start` starts the separate, long-running Node HTTP listener, which serves both `out/` and `/api/*` with the application's security headers. No PostgreSQL, Clerk, Stripe, `.env`, or migration job is required for this smoke deploy.

| Setting | Value |
| --- | --- |
| Service type | Custom / Node.js **web service** if offered; no Next.js function or middleware mapping |
| Service root / runtime working directory | Repository root (`/workspace` if that is the platform's mount) |
| Runtime | Node.js 22 |
| Install / build / start | `npm ci --no-audit --no-fund` / `npm run build` / `npm start` |
| Runtime environment | `NODE_ENV=production`, `HOST=0.0.0.0`, `ENABLE_PROFESSIONAL=false`, `ENABLE_BILLING=false` |
| Port | Use the platform-injected `PORT`; configure both ingress and probes to target that value. If both sides are configurable and no port is injected, set both to `8080`. |
| Routing | Forward the same origin to Node, including `/api/*` unchanged; do not add a trailing slash to API paths. Preserve the application's response headers. |
| Probes | `GET /api/health` and `GET /api/ready`, each expecting `200`, with no authentication, redirects, or static fallback |

If Couchflare does not expose a custom web-service preset, ask engineering for the equivalent configuration. A static-only preset can serve the anonymous frontend but cannot run the account API. The runtime must retain `package.json`, `scripts/serve.mjs`, `server/`, `security-headers.json`, all of `out/`, and production `node_modules/` (`package-lock.json` is required if installing those dependencies in the artifact). `out/` is part of the Node runtime artifact even if a separate CDN copy is uploaded. `.next/`, build source and dev dependencies are not needed at runtime.

If framework detection reports two redirects, the Next build emits two internal trailing-slash canonicalization rules. It emits no rewrites, middleware, or server functions. Do not apply those Next redirects in front of `/api/*` (for example, `/api/ready/` returns `404`). `vercel.json` declares only headers for static hosting; it has no middleware or routing declarations. Keep it in place, and preserve the Node server's actual response headers when proxying it.

Keep the existing start command. Deliver termination signals to the Node process (for example via supervision of the process group). Sending `SIGTERM` only to the `npm start` PID is not sufficient with the tested npm 10.9.9 on Linux. If a supervisor can only signal the process it launches, it can execute the same entry point directly: `node scripts/serve.mjs`.

To check the contract locally with Node 22, run `npm ci --no-audit --no-fund`, `npm run build`, then `npm run test:deployment`. The test assembles an isolated runtime directory, installs locked production dependencies, starts it on two injected ports, and checks the listening interface, probes and Node shutdown. `npm run test:api` covers an unavailable database with Professional enabled, and `npm run test:e2e -- privacy.spec.ts` verifies the browser data boundary against the production build.
