# Close Desk database setup

Phase 1 uses PostgreSQL 13+ for professional accounts, billing, entitlements, preferences, webhook deduplication, and audit records. Reconciliation files, rows, and workspaces stay in the browser and do not belong in this database.

Run the checkout's database commands from `_src/`, which contains `package.json`, `scripts/`, and `migrations/`. In an assembled runtime use its application working directory.

## Connect to the existing Shadw PostgreSQL instance

1. Select the existing **close desk test** resource in San Jose. Do not allocate a replacement. Confirm the actual PostgreSQL database name, not just the resource label. Inspect the provider's host, port, route and CA details without copying URLs into any shared output.
2. Compare Shadw’s `INTERNAL_DATABASE_URL` and its private host/port with the published `DATABASE_URL`. Prefer the native PostgreSQL private network endpoint that resolves and accepts TCP from the actual app container. Node-local addresses are not routable between separate containers unless the platform explicitly provides that mapping. A public gateway is suitable only if it speaks native PostgreSQL, has a verified TLS endpoint and its network access is authorized and restricted. `PRISMA_DATABASE_URL` is not needed; do not assume a Prisma proxy uses the native protocol. `SQL_HTTP_URL` is a different protocol and cannot be passed to `pg`.
3. Assign the selected native URL with the runtime login to the app’s server-only `DATABASE_URL`. Configure a separate direct native connection for the migrator. Use a DNS name on the server certificate. If the private endpoint uses an internal CA, obtain the CA chain from Shadw and set `DATABASE_SSL_CA` without relaxing certificate verification.
4. From the actual Shadw runtime, run `npm run db:check` with the app role to exercise DNS, TCP, TLS and authentication together. If it fails, check resolution and TCP from the same private network without extracting credentials to command arguments, then ask the operator to confirm the CA, endpoint and routing. Repeat from the authorized migration job with `npm run db:status`, then validate role separation and readiness. Neither route was tested from Shadw in this implementation.

Provide settings through your terminal environment for the CLI and through server-side secrets for the application. Do not commit credentials or expose them through `NEXT_PUBLIC_*` variables. If constructing a URL, percent-encode special characters in the username, password, and database name.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Runtime role connection URL, e.g. `postgresql://close_desk_runtime:PASSWORD@db.example.org:5432/close_desk?sslmode=verify-full`. Used by the app and `db:check`. |
| `DATABASE_MIGRATION_URL` | Required for `db:migrate`, `db:status`, and the ledger portion of `db:verify`; none falls back to `DATABASE_URL`. Use the direct private endpoint for DDL. Keep this credential in the migration job only. |
| `DATABASE_DIAGNOSTICS_URL` | Operator-only diagnostic login for `db:verify`. Do not inject into the app. |
| `DATABASE_SSL_MODE` | Optional override for the URL’s `sslmode`. Default `verify-full`. The `require` spelling also validates the chain and hostname. Use `disable` only for isolated local development that has no TLS. |
| `DATABASE_SSL_CA` | Optional private CA certificate chain in PEM format, either multiline or with literal `\n` line breaks. It replaces the default trust roots for these pools only. Use the CA supplied by the administrator, not an unverified certificate from the endpoint. |
| `DATABASE_POOL_MAX` | Maximum connections per app process (default `5`). Account for all replicas and worker processes when sizing DevHub’s connection limit. |
| `DATABASE_CONNECT_TIMEOUT_MS` | Connection/pool acquisition timeout in milliseconds (default `5000`). |

The client uses TLS 1.2 or newer and does not support skipping certificate verification while using TLS. Supported URL options are `sslmode`, `application_name`, and `channel_binding=prefer|disable`. If a provider URL contains `channel_binding=require`, check the provider’s requirements before changing it: this client can use channel binding when offered but cannot require it. Do not set `NODE_TLS_REJECT_UNAUTHORIZED=0`.

## Roles, bootstrap, and migration

Use a dedicated database so the bootstrap’s `PUBLIC` revocations do not affect unrelated apps. Do not reuse the DevHub database owner credential in Node or Cursor.

| Login | Scope |
|---|---|
| `close_desk_migrator` | Owns migration objects and ledger; can create objects in `public` and create the diagnostic schema. |
| `close_desk_runtime` | Least-privilege app DML, no object ownership or migration ledger access. |
| `close_desk_diagnostics` | Optional operator/MCP login; only the named aggregate views in `close_desk_diagnostics`. No raw tables, DDL, or writes. |

1. As the database administrator, run `psql -X -f scripts/db-bootstrap.sql` against the dedicated database. Provision separate login credentials using the provider’s credential mechanism; keep them out of command arguments and history by using the operator’s secure connection/service settings. If roles already exist, verify their attributes and memberships: neither runtime nor diagnostics can inherit, assume, or own anything that bypasses these restrictions.
2. Before upgrading a database created under Phase 1, check ownership of the existing objects and migration ledger. If migration previously ran as the app or admin login, run `psql -X -f scripts/db-adopt-phase1.sql` as the administrator and remove lingering grants from the old runtime role. Do not edit `0001` or the ledger to adapt it. The role bootstrap restricts these roles inside this database; for a shared PostgreSQL instance, the operator must also deny access to unrelated databases via Shadw’s role/network controls. PostgreSQL privileges granted to `PUBLIC` in other databases are not overridden by a per-role `REVOKE`.
3. From the private job network, use the commands below. Inject the runtime connection for `db:check` and the migrator connection for `db:status` and `db:migrate`. Verify the selected database and pending versions before applying changes.

```sh
npm run db:check
npm run db:status
npm run db:migrate
npm run db:status
```

`db:check` checks the application connection in a read-only transaction; it does not assert that the schema or the app grants are ready. `db:status` reports applied/pending files and validates their checksums in a read-only snapshot. Neither creates the migration ledger. `db:migrate` creates it when needed, obtains a transaction-scoped PostgreSQL advisory lock, validates the applied history, and commits all pending SQL and its SHA-256 records together. Concurrent invocations against the same database serialize.

4. As the administrator/object owner, run `psql -X -f scripts/db-grants.sql` against the same database after migration and before serving the new application. This is the runtime and diagnostic allowlist; review and reapply it when migrations change permissions. From the operator job, run `npm run db:verify` with all three role URLs pointed at the same database. It checks applied migration checksums, required columns, constraints and indexes, the application table allowlist, and effective runtime and diagnostics grants, all read-only. Validate the positive and negative probes in the [database acceptance checklist](PHASE1_DATABASE_ACCEPTANCE.md). Keep the diagnostic login within the operator job unless optional MCP is enabled. The application keeps account deletion tombstones in `public.users` so an old Clerk identifier cannot silently recreate a deleted account.

For optional operator diagnostics, follow the [Cursor PostgreSQL MCP setup](POSTGRES_MCP_SETUP.md). PostgreSQL privileges enforce its data boundary; the role is not a substitute for the runtime login.

## Updating and rolling back

- Add a new `migrations/NNNN_description.sql` file with a version higher than existing files. Never rename or edit an applied file, including its line endings: the checksum covers exact bytes. Review changes in a scratch database first.
- Keep each migration transaction-compatible. Do not include `BEGIN`, `COMMIT`, `ROLLBACK`, or statements such as `CREATE INDEX CONCURRENTLY` inside a migration file.
- Before applying a schema change to a live environment, take a backup or confirm point-in-time recovery and check compatibility with the deployed application. Apply compatible changes before deploying code that needs them.
- SQL failures roll back the whole pending batch and the ledger changes; correct the issue and rerun. If a connection drops around commit, run `db:status` to confirm what committed before taking action.
- There is no automatic down-migration. To undo an applied schema change, add a reviewed forward migration with compensating SQL. For data loss or incompatible changes, restore a verified backup to a separate database, validate it, and perform a coordinated cutover. Do not manually delete ledger rows or drop the Phase 1 tables to roll back a live deployment.

The database tests always check the static migration and pool settings. For live PostgreSQL checks, point `PHASE1_TEST_DATABASE_URL` at a disposable loopback PostgreSQL cluster using a role with `CREATEDB`; the tests create and drop their own randomly named databases:

```sh
PHASE1_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55439/postgres \
  npm test -- tests/unit/database.test.ts
```
