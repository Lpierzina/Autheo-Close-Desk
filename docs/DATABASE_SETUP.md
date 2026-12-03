# Close Desk database setup

Phase 1 uses PostgreSQL 13+ for professional accounts, billing, entitlements, preferences, webhook deduplication, and audit records. Reconciliation files, rows, and workspaces stay in the browser and do not belong in this database.

## Connect to a DevHub PostgreSQL instance

1. Open [Autheo DevHub](https://dev.autheo.com/), select the app’s project/environment, and create a **PostgreSQL** database service there. Use a dedicated database per environment. Wait for DevHub’s service view to show it is running.
2. Open the database service’s connection information. Use the private/network connection string when the Node application and database run in distinct networked containers. Use a node-local connection only if DevHub confirms it is reachable from the application runtime. Never infer that `localhost` points at a different container. No public PostgreSQL listener is required.
3. Store the reachable `DATABASE_URL` in the application’s server-side environment. No `PRISMA_DATABASE_URL` is needed. Use a DNS name on the server certificate. If the private endpoint uses an internal CA, obtain the CA chain from DevHub and set `DATABASE_SSL_CA` without relaxing certificate verification.
4. From a DevHub job or shell on the same effective private network, run `npm run db:check` with the app role. If private DNS/routing or TLS fails, confirm endpoint, colocated networking, and CA with DevHub engineering before enabling Professional. Do not copy secrets into screenshots, support tickets, or automated logs.

Provide settings through your terminal environment for the CLI and through server-side secrets for the application. Do not commit credentials or expose them through `NEXT_PUBLIC_*` variables. If constructing a URL, percent-encode special characters in the username, password, and database name.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Application role connection URL, e.g. `postgresql://close_desk_app:PASSWORD@db.example.org:5432/close_desk?sslmode=verify-full`. Used by `db:check`. |
| `DATABASE_MIGRATION_URL` | Migration role connection URL for `db:migrate` and `db:status`. Use DevHub’s direct connection endpoint for DDL. If unset, these commands use `DATABASE_URL`; keep the migration credential out of the web runtime. |
| `DATABASE_SSL_MODE` | Optional override for the URL’s `sslmode`. Default `verify-full`. The `require` spelling also validates the chain and hostname. Use `disable` only for isolated local development that has no TLS. |
| `DATABASE_SSL_CA` | Optional private CA certificate chain in PEM format, either multiline or with literal `\n` line breaks. It replaces the default trust roots for these pools only. Use the CA supplied by the administrator, not an unverified certificate from the endpoint. |
| `DATABASE_POOL_MAX` | Maximum connections per app process (default `5`). Account for all replicas and worker processes when sizing DevHub’s connection limit. |
| `DATABASE_CONNECT_TIMEOUT_MS` | Connection/pool acquisition timeout in milliseconds (default `5000`). |

The client uses TLS 1.2 or newer and does not support skipping certificate verification while using TLS. Supported URL options are `sslmode`, `application_name`, and `channel_binding=prefer|disable`. If a provider URL contains `channel_binding=require`, check the provider’s requirements before changing it: this client can use channel binding when offered but cannot require it. Do not set `NODE_TLS_REJECT_UNAUTHORIZED=0`.

## Roles and first migration

Have the database administrator provision non-superuser migration and application login roles using DevHub’s credential mechanism. The migration role needs `CONNECT`, `USAGE` and `CREATE` on schema `public`, and must own the objects it migrates. The application role needs `CONNECT`, `USAGE` on `public`, and only the table privileges the API uses. Do not make the application role a member of the migration role or a database/schema owner.

Example grants for a dedicated `close_desk` database (replace names as appropriate). Run these as the database/schema owner:

```sql
GRANT CONNECT ON DATABASE close_desk TO close_desk_migrator, close_desk_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO close_desk_migrator;
GRANT USAGE ON SCHEMA public TO close_desk_app;
```

With the connection settings in the environment:

```sh
npm run db:check
npm run db:status
npm run db:migrate
npm run db:status
```

`db:check` checks the application connection in a read-only transaction; it does not assert that the schema or the app grants are ready. `db:status` reports applied/pending files and validates their checksums in a read-only snapshot. Neither creates the migration ledger. `db:migrate` creates it when needed, obtains a transaction-scoped PostgreSQL advisory lock, validates the applied history, and commits all pending SQL and its SHA-256 records together. Concurrent invocations against the same database serialize.

After the first migration, grant runtime access as the table owner:

```sql
GRANT SELECT, INSERT, UPDATE ON public.users, public.webhook_events TO close_desk_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.subscriptions, public.entitlements TO close_desk_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_preferences TO close_desk_app;
GRANT SELECT (user_id), UPDATE (user_id) ON public.audit_events TO close_desk_app;
GRANT INSERT (user_id, event_category, event_type) ON public.audit_events TO close_desk_app;
```

These are the initial API grants; add specific privileges in later migrations when new operations need them. Do not grant the runtime role access to `public.schema_migrations` or blanket grants on all future tables. Verify that inherited grants or grants to `PUBLIC` do not give it DDL privileges. The application keeps account deletion tombstones in `public.users` so an old Clerk identifier cannot silently recreate a deleted account.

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
