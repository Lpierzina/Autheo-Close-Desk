-- Optional, only for upgrading an existing Close Desk database whose 0001
-- relations are owned by another login. Run as the administrator after
-- db-bootstrap.sql and before db:migrate. This preserves data and checksums.
\set ON_ERROR_STOP on
BEGIN;
ALTER TABLE public.schema_migrations OWNER TO close_desk_migrator;
ALTER TABLE public.users OWNER TO close_desk_migrator;
ALTER TABLE public.subscriptions OWNER TO close_desk_migrator;
ALTER TABLE public.entitlements OWNER TO close_desk_migrator;
ALTER TABLE public.user_preferences OWNER TO close_desk_migrator;
ALTER TABLE public.webhook_events OWNER TO close_desk_migrator;
ALTER TABLE public.audit_events OWNER TO close_desk_migrator;
COMMIT;
