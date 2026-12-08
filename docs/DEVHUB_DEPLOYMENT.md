# Deploy to Autheo DevHub

## Free: DevHub static format

The repository root follows the [DevHub static format](https://devhub-format-3.couchflare.app/). Its `fluid.json` and `vercel.json` select a committed `site/`; `site/vercel.json` also supports selecting that directory directly on Vercel. Next.js, `package.json`, the Dockerfile and the Professional Node service live under `_src/`, so the default Free import has no root framework or container marker.

1. If changing the app or build inputs, rebuild and validate with Node 22 and Python 3:

   ```sh
   cd _src
   npm ci --no-audit --no-fund
   npm run build:devhub
   npm run check:devhub
   npm run test:e2e:devhub
   cd ..
   git clone https://github.com/autheo-os/devhub-format.git /tmp/devhub-format
   python3 /tmp/devhub-format/tools/check_format.py .
   ```

   Commit the refreshed `site/` and `vercel.json` with the source changes. The checker may warn about Next's root-absolute asset and navigation URLs. Serve `site/` at `/` on its own hostname. For a plain local preview, use `python3 -m http.server 4200 --directory site` from the repository root.
2. Connect this repository to the Free project with the default **Root Directory** (`.`); no install, build, start, environment variables, or port are needed. If a failed project saved Next.js detection or a prior release used `deploy/devhub`, reset its build settings to defaults (including Root Directory) before starting a fresh deploy. For the [Git API](https://dev.autheo.com/docs/api-reference/deployments/create-a-deployment), omit `root_dir` or use `"root_dir": "."`.
3. Confirm the preview logs select `site` as static output and run no `npm ci`, build, or start commands. Open `/`, reload `/guide/` and `/reconcile/` directly, and run the synthetic sample through CSV export. Check that the host serves `/_next/` assets and route payloads, returns `404` for `/api/config`, and does not expose `_src/` or server source. Verify `X-Frame-Options: DENY` on documents and the CSP meta tag in the exported HTML. There are no API health probes, accounts, or billing on this static lane. Promote only after the preview passes; roll back by redeploying a known-good static commit and its matching project settings.

## Professional: Node web service

Start with a separate DevHub staging app and test-mode integrations. Do not change the existing public deployment during staging. See the [Shadw Professional repair procedure](SHADW_DEPLOYMENT.md#repair-the-existing-professional-deployment) for the existing Professional hostname, header precedence, and runtime database diagnostics.

1. In [Autheo DevHub](https://dev.autheo.com/), select the authorized project and connect to the existing `close desk test` Shadw database as described in [Database setup](DATABASE_SETUP.md). Do not provision another database for this integration. Verify the app and migration job are placed on a network that can resolve and reach it; a database container’s loopback address is not the app container’s loopback address.
2. Deploy the feature branch to the Professional preview project with **Root Directory** `_src` (`"root_dir": "_src"` in the Git API). If explicitly using the custom Node web-service lane, select Node 22 and use `_src` as the working directory. If this project auto-selects the Dockerfile instead, follow the [container instructions](SHADW_DEPLOYMENT.md#professional-only-dockerfile-deployment). For ZIP-based Node deployment, archive only the application subtree (`git archive --format=zip --output=close-desk.zip HEAD:_src`); do not include `.env`, `node_modules`, or private data.
3. Use `npm ci` for install, `npm run build` for build, and `npm start` for start. Select a **Node web service**, not a static output deployment for Professional. Configure the ingress’s target to match `PORT` (default `3000`); the service binds `0.0.0.0` by default. Terminate TLS at DevHub’s ingress and enforce HTTPS there. Keep request bodies/authorization headers out of ingress logs.
4. Configure server-side runtime environment values from [`.env.example`](../_src/.env.example). Set `NODE_ENV=production` and set `APP_URL` to the canonical HTTPS origin for this environment. Leave both feature flags off for a Free-only smoke deploy. When enabling Professional, add the runtime-only private database credential and Clerk config, including the lifecycle webhook secret; add the Stripe test configuration before turning on billing. Do not copy production keys to staging. There is no need to rebuild for an environment change; restart the Node service.
5. When setting up Professional, follow [database setup](DATABASE_SETUP.md) to bootstrap distinct roles, migrate with explicit `DATABASE_MIGRATION_URL`, and apply the object grants. Perform these steps from a one-off job or shell **in the intended private network**. Keep the migrator credential in that job only. Do not add migrations to the start command.
6. Configure `GET /api/health` (expect `200`) for liveness and `GET /api/ready` (expect `200`) for readiness. Use the exact paths without trailing slashes. Both also accept `HEAD` with the same status and no body. An unready database returns a sanitized `503` on readiness; it does not prevent the already-running process from serving Free pages. Check ingress behavior: if readiness removes the only instance from routing, the ingress can still make Free unavailable. Where continuous Free access is required, retain the separate static Free deployment or use liveness for public ingress and monitor readiness independently.
7. Follow [Clerk setup](CLERK_SETUP.md), [Stripe setup](STRIPE_SETUP.md), and the [acceptance smoke checklist](PHASE1_ACCEPTANCE.md). Check browser requests with synthetic records; include staging requests to both providers and webhook deliveries. Confirm disabled or unavailable paid dependencies deny paid operations.

To promote, confirm the approved app origin, database access and migrations, and the intended Clerk instance. Validate Stripe test-mode acceptance before a separate live billing rollout. Smoke test under the approved origin before switching traffic. For application rollback, redeploy the previous compatible build; database rollback is separate. If DevHub lacks a one-off job, private network routing, TLS CA/hostname details, or secure webhook ingress, obtain those from DevHub engineering before enabling Professional.

Turn off payment traffic deliberately: disabling billing disables Stripe processing in this service, including deletion cleanup for customers with billing references. If an environment with paying customers must stop new sales while continuing billing operations, first coordinate Checkout availability and webhook/deletion coverage with the operator; do not leave customers with active subscriptions and no cancellation path.

### Account page loads but Clerk sign-in is unavailable

On the **Professional** hostname, check the response status and content type before changing credentials:

```sh
origin='https://your-professional-host.example'
for endpoint in health config ready; do
  curl -sS -o /dev/null -w "/api/$endpoint: %{http_code} %{content_type}\n" "$origin/api/$endpoint"
done
```

- **`200 text/html`** (often the homepage) or **`404`** on `/api/config` means the request is not reaching the account config handler. A successful account page load only proves the static files are being served. Runtime variables cannot enable Clerk on a static deployment. In the Professional project's build settings, select `_src` as Root Directory, clear the static/framework output override (including `site` or `out`), and use a Node web service (`npm ci`, `npm run build`, `npm start`) or the [Professional Dockerfile](SHADW_DEPLOYMENT.md#professional-only-dockerfile-deployment). Route all paths, including `/api/*`, to Node; remove any homepage fallback in front of it. Redeploy to the same environment scope as the runtime variables. Keep the Free project's root at `.`.
- **`200 application/json`** on `/api/health` and `/api/config` confirms the API is reachable. Check that the config body reports `professionalEnabled: true`. For the first Clerk test, set `NODE_ENV=production`, `ENABLE_PROFESSIONAL=true`, `ENABLE_BILLING=false`, and `APP_URL` to the exact Professional HTTPS origin. Use keys from the same Clerk test instance and configure the `/account/` return URL there. `ENABLE_BILLING=true` requires Stripe credentials and a price at startup; it is not needed for sign-in.
- **`503`** on `/api/ready` with a healthy `/api/health` means the Node process is up but account dependencies are not ready. Follow the [runtime database and migration checks](SHADW_DEPLOYMENT.md#run-the-database-check-from-the-app-runtime). When all three endpoints return JSON with status `200`, test sign-in with a disposable Clerk user and confirm the redirect back to `/account/`.

## Free-only smoke deploy and runtime packaging

The Next.js build only emits static pages. `npm start` starts the separate, long-running Node HTTP listener, which serves both `out/` and `/api/*` with the application's security headers. No PostgreSQL, Clerk, Stripe, `.env`, or migration job is required for this smoke deploy.

| Setting | Value |
| --- | --- |
| Service type | Custom / Node.js **web service** if offered; no Next.js function or middleware mapping |
| Service root / runtime working directory | `_src` in the Git project; the directory containing `package.json` in the assembled runtime |
| Runtime | Node.js 22 |
| Install / build / start | `npm ci --no-audit --no-fund` / `npm run build` / `npm start` |
| Runtime environment | `NODE_ENV=production`, `HOST=0.0.0.0`, `ENABLE_PROFESSIONAL=false`, `ENABLE_BILLING=false` |
| Port | Use the platform-injected `PORT`; configure both ingress and probes to target that value. If both sides are configurable and no port is injected, set both to `8080`. |
| Routing | Forward the same origin to Node, including `/api/*` unchanged; do not add a trailing slash to API paths. Preserve the application's response headers. |
| Probes | `GET /api/health` and `GET /api/ready`, each expecting `200`, with no authentication, redirects, or static fallback |

If the DevHub/Shadw project does not expose a custom web-service preset, use the [Professional-only Dockerfile deployment](SHADW_DEPLOYMENT.md#professional-only-dockerfile-deployment) or ask the operator for an equivalent runtime. A static-only preset can serve the anonymous frontend but cannot run the account API. The runtime must retain `package.json`, `scripts/serve.mjs`, `scripts/db.mjs` for `db:check`, `server/`, `security-headers.json`, all of `out/`, and production `node_modules/` (`package-lock.json` is required if installing those dependencies in the artifact). Use `npm run build` so the static fallback CSP is added to the exported HTML without embedding it in React's hydration data. On the Professional hostname, keep `out/` inside the Node runtime and use no separate static document route. `.next/`, build source and dev dependencies are not needed at runtime.

If framework detection reports two redirects, the Next build emits two internal trailing-slash canonicalization rules. It emits no rewrites, middleware, or server functions. Do not apply those Next redirects in front of `/api/*` (for example, `/api/ready/` returns `404`). `vercel.json` declares shared security headers but deliberately omits CSP. Free static pages get their policy from the exported HTML and block framing via `X-Frame-Options: DENY`; the Node service supplies the runtime policies, including the configured Clerk origin on Professional. Preserve the Node server's headers when proxying it.

Keep the existing start command. Deliver termination signals to the Node process (for example via supervision of the process group). Sending `SIGTERM` only to the `npm start` PID is not sufficient with the tested npm 10.9.9 on Linux. If a supervisor can only signal the process it launches, it can execute the same entry point directly: `node scripts/serve.mjs`.

To check the contract locally with Node 22, run `npm ci --no-audit --no-fund`, `npm run build`, then `npm run test:deployment` from `_src/`. The test assembles an isolated runtime directory, installs locked production dependencies, starts it on two injected ports, and checks the listening interface, probes and Node shutdown. `npm run test:api` covers an unavailable database with Professional enabled, and `npm run test:e2e -- privacy.spec.ts` verifies the browser data boundary against the production build.
