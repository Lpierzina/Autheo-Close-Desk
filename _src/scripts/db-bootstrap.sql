-- Run with psql as the administrator of the dedicated Close Desk database,
-- before db:migrate. Provision each LOGIN's credential separately.
\set ON_ERROR_STOP on
BEGIN;

SELECT format('CREATE ROLE %I LOGIN NOINHERIT', role_name)
FROM (VALUES ('close_desk_migrator'), ('close_desk_runtime'), ('close_desk_diagnostics')) AS roles(role_name)
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = role_name)
\gexec

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_roles AS r
    WHERE r.rolname IN ('close_desk_migrator', 'close_desk_runtime', 'close_desk_diagnostics')
      AND (NOT r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
        OR EXISTS (
          SELECT FROM pg_catalog.pg_roles AS other
          WHERE other.oid <> r.oid AND pg_catalog.pg_has_role(r.oid, other.oid, 'MEMBER')
        ))
  ) THEN
    RAISE EXCEPTION 'Close Desk roles must be unprivileged logins without membership in other roles';
  END IF;
END
$$;

SELECT pg_catalog.current_database() AS database_name \gset
REVOKE ALL PRIVILEGES ON DATABASE :"database_name" FROM PUBLIC, close_desk_runtime, close_desk_diagnostics;
GRANT CONNECT ON DATABASE :"database_name" TO close_desk_runtime, close_desk_diagnostics;
-- CREATE is needed by the migrator to create the reporting schema.
GRANT CONNECT, CREATE ON DATABASE :"database_name" TO close_desk_migrator;

REVOKE ALL PRIVILEGES ON SCHEMA public FROM PUBLIC, close_desk_runtime, close_desk_diagnostics;
GRANT USAGE, CREATE ON SCHEMA public TO close_desk_migrator;
GRANT USAGE ON SCHEMA public TO close_desk_runtime;

ALTER ROLE close_desk_diagnostics IN DATABASE :"database_name" SET search_path = pg_catalog, close_desk_diagnostics;
ALTER ROLE close_desk_diagnostics IN DATABASE :"database_name" SET default_transaction_read_only = on;
COMMIT;
