-- Run with psql as the administrator/object owner after successful db:migrate.
-- Reapply when deploying new migrations; update this allowlist as needed.
\set ON_ERROR_STOP on
BEGIN;

REVOKE ALL PRIVILEGES ON SCHEMA close_desk_diagnostics FROM PUBLIC, close_desk_runtime, close_desk_diagnostics;
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public, close_desk_diagnostics FROM PUBLIC, close_desk_runtime, close_desk_diagnostics;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public, close_desk_diagnostics FROM PUBLIC, close_desk_runtime, close_desk_diagnostics;
REVOKE ALL PRIVILEGES ON ALL ROUTINES IN SCHEMA public, close_desk_diagnostics FROM PUBLIC, close_desk_runtime, close_desk_diagnostics;

GRANT SELECT (id, clerk_user_id, account_status, created_at, updated_at, primary_email, email_verified, first_name,
              last_name, clerk_created_at, clerk_updated_at, clerk_last_sign_in_at, profile_synced_at,
              first_app_auth_at, last_app_auth_at, last_activity_at, clerk_deleted_at),
      INSERT (clerk_user_id, account_status, clerk_deleted_at),
      UPDATE (account_status, updated_at, primary_email, email_verified, first_name, last_name, clerk_created_at,
              clerk_updated_at, clerk_last_sign_in_at, profile_synced_at, first_app_auth_at, last_app_auth_at,
              last_activity_at, clerk_deleted_at)
  ON public.users TO close_desk_runtime;

GRANT DELETE ON public.subscriptions TO close_desk_runtime;
GRANT SELECT (id, user_id, billing_provider_customer_id, billing_provider_subscription_id, plan_identifier,
              subscription_status, current_billing_period_end, cancel_at_period_end, created_at, updated_at,
              activated_at, current_billing_period_start),
      INSERT (user_id, billing_provider_customer_id, plan_identifier, subscription_status),
      UPDATE (billing_provider_subscription_id, subscription_status, current_billing_period_end, cancel_at_period_end,
              updated_at, activated_at, current_billing_period_start)
  ON public.subscriptions TO close_desk_runtime;

GRANT DELETE ON public.entitlements TO close_desk_runtime;
GRANT SELECT (user_id, plan_identifier, feature_identifier, feature_limit, entitlement_status, valid_from, valid_until),
      INSERT (user_id, plan_identifier, feature_identifier, feature_limit, entitlement_status, valid_until),
      UPDATE (plan_identifier, feature_limit, entitlement_status, valid_until, updated_at)
  ON public.entitlements TO close_desk_runtime;

GRANT DELETE ON public.user_preferences TO close_desk_runtime;
GRANT SELECT (user_id, preferences, company_name, job_title, account_type, tokenization_inquiry_at),
      INSERT (user_id, preferences, company_name, job_title, account_type, tokenization_inquiry_at),
      UPDATE (preferences, company_name, job_title, account_type, tokenization_inquiry_at, updated_at)
  ON public.user_preferences TO close_desk_runtime;

GRANT SELECT (provider, external_event_id, processing_status),
      INSERT (provider, external_event_id, event_type, processing_status),
      UPDATE (processing_status, processed_at)
  ON public.webhook_events TO close_desk_runtime;

GRANT SELECT (user_id, event_type), INSERT (user_id, event_category, event_type), UPDATE (user_id)
  ON public.audit_events TO close_desk_runtime;

-- A view owner can access the underlying tables. Do not grant the MCP login any
-- table/column access, including to public.schema_migrations or pg_read_all_data.
GRANT USAGE ON SCHEMA close_desk_diagnostics TO close_desk_diagnostics;
GRANT SELECT ON close_desk_diagnostics.account_summary,
                close_desk_diagnostics.registrations_daily,
                close_desk_diagnostics.subscription_summary
  TO close_desk_diagnostics;
COMMIT;
