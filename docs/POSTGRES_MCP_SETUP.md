# Cursor PostgreSQL diagnostics

This is an optional operator tool. Close Desk never runs or depends on MCP. Use it with synthetic data or an approved staging environment, from an operator machine with an approved private route to PostgreSQL. Do not expose PostgreSQL or an MCP HTTP endpoint to make it reachable.

1. Follow [database setup](DATABASE_SETUP.md), including the exact diagnostic grants. Give the operator only the `close_desk_diagnostics` login. PostgreSQL privileges, not MCP’s restricted mode, are the data boundary.
2. Install [uv](https://docs.astral.sh/uv/getting-started/installation/) on the machine that runs Cursor’s local tool. Supply `CLOSE_DESK_DIAGNOSTICS_URL` through the operator’s secret manager to the process launching Cursor. An integrated terminal export does not configure an already-running Cursor process. Use a private hostname matching the server certificate, `sslmode=verify-full` and, for a private CA, libpq’s `sslrootcert` URL parameter or `PGSSLROOTCERT` in the tool environment. The Node service’s `DATABASE_SSL_CA` setting does not configure libpq. Never pass the URL as a command argument or print it while diagnosing setup.
3. Use this example in personal `~/.cursor/mcp.json` or an untracked project `.cursor/mcp.json`. Do not commit the active config or a secret. According to the [Cursor MCP documentation](https://cursor.com/docs/context/mcp#config-interpolation), `${env:NAME}` resolves the launcher’s environment in `env` values. It does not implicitly load the app’s `.env`. This example is for the local Cursor client, not hosted Cloud Agents.

```json
{
  "mcpServers": {
    "close-desk-postgres-diagnostics": {
      "type": "stdio",
      "command": "uvx",
      "args": [
        "--from",
        "git+https://github.com/crystaldba/postgres-mcp.git@03c9b31684c178dff0a4139811626411083cebf6",
        "postgres-mcp",
        "--transport=stdio",
        "--access-mode=restricted"
      ],
      "env": {
        "DATABASE_URI": "${env:CLOSE_DESK_DIAGNOSTICS_URL}"
      }
    }
  }
}
```

The pin is an [immutable source revision from crystaldba/postgres-mcp](https://github.com/crystaldba/postgres-mcp/tree/03c9b31684c178dff0a4139811626411083cebf6), not a mutable branch or image tag. The [published PyPI 0.3.0 package](https://pypi.org/project/postgres-mcp/0.3.0/) could not resolve `pglast==7.2.0`; this source revision uses an available parser range. The source pin does not lock every transitive dependency. Review resolved dependencies when approving it for operator use.

The pinned server passed a local stdio handshake with disposable PostgreSQL 16: all three aggregate queries succeeded, a raw account-table read was denied by PostgreSQL, and a write was rejected in restricted mode. This did not test a Cursor desktop client’s environment injection or any remote environment’s networking and TLS.

Keep operator queries on the three named views (use schema-qualified names):

```sql
SELECT * FROM close_desk_diagnostics.account_summary;
SELECT * FROM close_desk_diagnostics.registrations_daily ORDER BY registration_day DESC LIMIT 14;
SELECT * FROM close_desk_diagnostics.subscription_summary;
```

Run the [positive and negative probes](PHASE1_DATABASE_ACCEPTANCE.md) against synthetic data before use. Do not grant raw tables, statistics roles, additional extensions, or more privileges if introspection tools fail. Small counts can reveal that an account or subscription exists; do not make results public or paste them into shared chats or tickets. Prefer direct `psql` against the same views if the local tool is unavailable.

## What this role can diagnose

- Use `list_schemas`, `list_objects` and `get_object_details` for the diagnostic views and their column definitions. For migrations, table constraints and required indexes use the versioned SQL and `db:status`/`db:verify`; verify catalog metadata without selecting from account tables.
- Use `analyze_db_health` for whichever checks succeed with standard PostgreSQL metadata, or query aggregate connection counts from `pg_stat_activity` without selecting query text or individual session fields. Check application database size with `pg_database_size(current_database())` where allowed.
- Use `explain_query` without `ANALYZE` on approved view queries to inspect plans. Top-query and index-advisor tools can require `pg_stat_statements`, `hypopg`, raw query text, write-capable sessions or greater privileges. Do not enable extensions or broaden this role for them. For missing/inefficient index investigations, reproduce the workload using synthetic data on an isolated database, or have an authorized DBA review redacted plans through existing operational tooling.

## Private access from Cursor

The Shadw private endpoint was not available to this cloud runner. Use Cursor on an approved workstation with private DNS/routing (such as the authorized VPN), or run the local stdio process on a remote development host already attached to that network. If the operator provides an SSH bastion, an approved loopback-only forward is another option:

```sh
ssh -N -o ExitOnForwardFailure=yes \
  -L "127.0.0.1:${LOCAL_PORT}:${PRIVATE_PG_DNS}:${PRIVATE_PG_PORT}" \
  "$AUTHORIZED_BASTION"
```

In the secret-managed libpq URI use the database’s certificate hostname and the forwarded port, plus `hostaddr=127.0.0.1` and `sslmode=verify-full` so TLS still checks the private database’s hostname. Leave the database ingress rules unchanged. Run the restricted view probes locally and record only the outcome. HTTP/SSE is not used by this setup.
